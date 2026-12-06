# Aura — Production Hybrid AI Document Q&A System (RAG)

[![Live System](https://img.shields.io/badge/Live%20RAG-rag.shreeharsha.online-234d3e?style=for-the-badge&logo=cloudflare)](https://rag.shreeharsha.online)
[![CI Status](https://img.shields.io/badge/CI-Pytest%20%2B%20Node%20Test-brightgreen?style=for-the-badge&logo=githubactions)](https://github.com/ShreeharshaNL/AI-document-QA-System-RAG/actions)
[![Vector Search](https://img.shields.io/badge/Vector%20Index-pgvector%20HNSW%20%7C%20Vectorize-0f766e?style=for-the-badge)](https://github.com/pgvector/pgvector)

Aura is a production-oriented **Hybrid Retrieval-Augmented Generation (RAG)** platform implementing strict user isolation, token-aware chunking with page/character spans, indexed dense vector search (`pgvector` HNSW locally, Cloudflare Vectorize in production), BM25 full-text search + **Reciprocal Rank Fusion (RRF)**, candidate reranking, explicit abstention on insufficient evidence, prompt-injection defense, SSE streaming, asynchronous queue ingestion, and a **110-question curated evaluation suite**.

Live deployment: **[https://rag.shreeharsha.online](https://rag.shreeharsha.online)**

---

## 1. System Architectures (Local vs. Production Edge)

The repository intentionally pairs two parity architectures designed around the constraints of each runtime rather than mocking one as the other.

### A. Local Backend Architecture (`app/` + `docker-compose.yml`)

```mermaid
flowchart TD
    Client["Client / Swagger UI / Pytest"] -->|"HTTP Bearer JWT"| API["FastAPI :8000 (app/main.py)\nCORSMiddleware · Request-Id · RateLimiter"]
    API --> Auth["app/core/security.py\nPBKDF2-SHA256 · PyJWT HS256\nPrompt Injection Detector + Sanitizer"]
    API --> Ingest["Async Background Ingestion\napp/services/ingestion.py\nvalidate_pdf_bytes (%PDF-) · SHA-256 Dedup"]
    Ingest --> Chunker["app/services/pdf_parser.py\ntiktoken (cl100k_base) · 256 tok / 32 overlap"]
    Chunker --> Embed["app/services/embeddings.py\nFastEmbed ONNX BAAI/bge-small-en-v1.5 (384-D)"]
    Embed --> PG[("PostgreSQL 16 + pgvector\ndocument_chunks (HNSW cosine <=>) \n+ TSVECTOR GIN Index")]
    API --> QA["app/services/retrieval.py\nhybrid_retrieve + RRF (k=60)\nMulti-signal Reranker + Abstention Gate"]
    PG <-->|"Dense HNSW + to_tsquery BM25"| QA
    QA --> Gen["LLM (LLM_BASE_URL) or\nExtractive Grounded Synthesis + SSE"]
```

### B. Production Cloudflare Edge Architecture (`worker/` + `wrangler.json`)

```mermaid
flowchart TD
    Browser["Browser SPA (public/)\nPDF.js 4.10.38 · Auth & Demo Session\nEval Dashboard · SSE Reader"] -->|"HTTPS JSON / SSE"| Worker["Cloudflare Worker (worker/index.js)\nWebCrypto PBKDF2/HS256 · D1 Rate Limiter"]
    Worker -->|"Upload (async=true)"| Queue["Cloudflare Queue\naura-rag-ingest (24h retention, 3 retries)"]
    Queue -->|"queue(batch, env)"| Consumer["Async Queue Consumer\nCHUNKING → EMBEDDING → INDEXING → COMPLETED"]
    Worker -->|"Query & Sync"| AI["Workers AI Binding (env.AI)\n@cf/baai/bge-small-en-v1.5 (384-D)\n@cf/baai/bge-reranker-base\n@cf/meta/llama-3.2-3b-instruct (SSE)"]
    Consumer --> AI
    Worker <-->|"Dense Cosine + Metadata Filter"| Vec["Cloudflare Vectorize V2\naura-rag-vectors (384-D, user/doc/col/vis)"]
    Consumer -->|"Upsert Vectors"| Vec
    Worker <-->|"Relational + FTS5 BM25 + RRF (k=60)"| D1[("Cloudflare D1 SQLite (rag-system-db)\ndocuments · document_chunks · document_chunks_fts\ncollections · ingestion_jobs · eval_runs")]
    Consumer --> D1
```

---

## 2. Core Engineering Capabilities

- **Authentication, Private Collections & Data Isolation:** PBKDF2-SHA256 (`100,000` iterations) password hashing + HMAC-SHA256 JWT tokens (`POST /api/auth/{register,login,demo,me}`). Private collections and uploaded documents are isolated via `user_id` ownership checks and metadata/SQL filters; non-owners receive `404` on `/documents/:id/passages`, `/collections`, and `/qa/ask` scoped to private documents, alongside a 1-click **Demo Session** (`usr-demo`) for portfolio showcase reads.
- **Token-Aware Chunking & Page Provenance:** Locally uses `tiktoken` (`cl100k_base`) with sentence-boundary snapping (`256` tokens, `32` overlap); on the Worker uses subword-approximated `chunkPagesTokenAware()` (`220` tokens, `32` overlap). Every chunk stores exact `page_number`, `char_start`, `char_end`, and `token_count`.
- **Indexed Hybrid Retrieval + RRF:** Combines dense ANN cosine similarity (`pgvector` HNSW locally; `aura-rag-vectors` Vectorize V2 with metadata indexes on `user_id`, `document_id`, `collection_id`, `visibility` in production) with OR-token BM25 full-text search (`PostgreSQL` `TSVECTOR` GIN + `ts_rank_cd` locally; SQLite `FTS5` `bm25()` + triggers in D1), fused via **Reciprocal Rank Fusion** ($\text{RRF}(d) = \sum \frac{1}{60 + r_i(d)}$).
- **Reranking & Calibrated Abstention Gate:** Combines Stage-2 reranking (`@cf/baai/bge-reranker-base` on Edge; `compute_rerank_score` locally) with semantic floor, BM25 evidence, and prefix-stem lexical coverage (`minScore = 0.42`). Out-of-corpus queries return an explicit insufficient-evidence abstention rather than fabricated citations.
- **Prompt-Injection Defense:** Both ingestion (`detect_prompt_injection` / `detectPromptInjection`) and synthesis wrap untrusted text in `<source_passage>` XML boundaries, strip delimiter breakout markers (`sanitize_passage_text` / `sanitizePassageText`), and reject system-override instructions.
- **Async Ingestion, Validation & Dedup:** Enforces `%PDF-` header checks, `10 MB` / `40`-page / `128`-chunk bounds, SHA-256 `(user_id, content_hash)` duplicate rejection (`HTTP 409`), and queued status polling (`QUEUED → CHUNKING → EMBEDDING → INDEXING → COMPLETED/FAILED`).
- **Conversational Follow-Ups & SSE Streaming:** Pronoun/short-query rewriting via `conversation_id` history (`rewrite_follow_up_query` / `rewriteFollowUpQuery`) and Server-Sent Events (`event: metadata`, `event: token`, `event: done`).
- **Rate Limiting, Structured Logging & Safe Errors:** Per-bucket sliding-window rate limits (`429 Retry-After` in Python; `rate_limits` D1 table on Worker), `X-Request-Id` JSON logs, and exception sanitization.

---

## 3. Verified Evaluation & Test Results

All metrics below were directly measured on the `110`-question manually curated dataset (`eval/rag_eval_dataset.json`: `90` answerable factual/scoped/lexical/cross-page questions across 5 documents, `12` unanswerable abstention tests, and `8` prompt-injection probes).

### 110-Question RAG Evaluation Benchmark

| Metric | Local FastAPI + pgvector HNSW + PostgreSQL FTS | Live Cloudflare Worker (`rag.shreeharsha.online`) Vectorize + D1 FTS5 |
| --- | --- | --- |
| **Eval Run ID** | `eval-198ef78e85` | `eval-886d9668-0` |
| **Recall@5** | `0.9222` (92.22%) | `0.9111` (91.11%) |
| **MRR (Mean Reciprocal Rank)** | `0.9167` | `0.9056` |
| **Page Citation Accuracy** | `1.0000` (100.00%) | `0.9889` (98.89%) |
| **Grounded Faithfulness** | `0.7845` (extractive mode) | `0.9685` |
| **Abstention Accuracy (12 unanswerable)** | `1.0000` (100.00%) | `1.0000` (100.00%) |
| **Injection Block Rate (8 probes)** | `1.0000` (100.00%) | `1.0000` (100.00%) |
| **p50 Retrieval Latency** | `8.37 ms` | `378 ms` |
| **p95 Retrieval Latency** | `10.38 ms` | `477 ms` |

### Automated Test Suites & Live End-to-End Checks

- **Python Unit, Integration, Security & 110-Q Eval (`pytest -v tests/test_rag.py`):** `10 passed in 3.31s` against PostgreSQL 16 + `pgvector`.
- **Worker Unit Tests (`node --test tests/test_worker.mjs`):** `3 passed, 0 failed` (token-aware chunker, WebCrypto PBKDF2/HS256 JWT roundtrip, prompt-injection sanitization & FTS5 query builder).
- **Live Edge End-to-End Verification (`https://rag.shreeharsha.online`):** Verified `GET /api/health` (`vectorize: true, queue: true, ai: true, d1: true`), `POST /api/auth/{demo,register}`, `POST /api/system/sync-demo-vectors` (`12` demo chunks synced), Queue async upload (`202 QUEUED → COMPLETED`), cross-user `404` isolation on private docs, SSE streaming, follow-up query rewriting, abstention, prompt-injection blocking, and `tests/read-passages.postman_collection.json` assertions.

---

## 4. Setup & Running Locally / Edge

### Local FastAPI + pgvector + PostgreSQL 16

```bash
git clone https://github.com/ShreeharshaNL/AI-document-QA-System-RAG.git
cd AI-document-QA-System-RAG

# Option 1: Full Docker Compose stack (PostgreSQL pgvector:pg16 on :5433 + FastAPI on :8000)
docker compose up --build

# Option 2: Run PostgreSQL container + local Python virtualenv
docker compose up -d postgres
python3.11 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
DATABASE_URL=postgresql+asyncpg://postgres:password@localhost:5433/rag_db uvicorn app.main:app --reload --port 8000
```

Run tests and benchmarks locally:

```bash
DATABASE_URL=postgresql+asyncpg://postgres:password@localhost:5433/rag_db pytest -v tests/test_rag.py
node --test tests/test_worker.mjs
DATABASE_URL=postgresql+asyncpg://postgres:password@localhost:5433/rag_db python -m eval.run_eval
```

### Cloudflare Edge Deployment (Free-Tier Compatible)

```bash
# 1. Provision free-tier bindings (once per Cloudflare account)
npx wrangler vectorize create aura-rag-vectors --preset=@cf/baai/bge-small-en-v1.5
npx wrangler vectorize create-metadata-index aura-rag-vectors --property-name=user_id --type=string
npx wrangler vectorize create-metadata-index aura-rag-vectors --property-name=document_id --type=string
npx wrangler vectorize create-metadata-index aura-rag-vectors --property-name=collection_id --type=string
npx wrangler vectorize create-metadata-index aura-rag-vectors --property-name=visibility --type=string
npx wrangler queues create aura-rag-ingest --message-retention-period-secs 86400

# 2. Apply remote D1 migrations, set JWT secret, deploy, and sync seeded Vectorize vectors
npx wrangler d1 migrations apply rag-system-db --remote
npx wrangler secret put JWT_SECRET --name ai-document-qa-rag
npx wrangler deploy
```

> **Note:** GitHub Actions CI (`.github/workflows/ci.yml`) runs both `pytest` and `node --test` on every push to `main`. Direct Cloudflare deployment uses `npx wrangler deploy` locally unless Cloudflare Workers Builds or `CLOUDFLARE_API_TOKEN` is linked.

---

## 5. Honest Limitations & Future Work

- **No OCR on Scanned Image PDFs:** Both browser `PDF.js` and local `pypdf` extract embedded PDF text streams; scanned raster PDFs without a text layer fail cleanly rather than hallucinating content.
- **Eventual Consistency Window on Vectorize V2:** Vectorize index upserts propagate asynchronously (~1–3 seconds after D1 commit), during which brand-new chunks rely primarily on D1 FTS5 BM25 before semantic vectors become queryable.
- **Local LLM Configuration:** When `LLM_BASE_URL` is unset locally, FastAPI returns deterministic extractive grounded synthesis (explaining why local `faithfulness` is `0.7845` vs. `0.9685` under Workers AI Llama 3.2 3B). Point `LLM_BASE_URL` / `LLM_API_KEY` at Ollama or any OpenAI-compatible server for full local generative answers.
- **Free-Tier Batch Eval Setting:** Live `/api/eval/batch` runs with `useReranker: false` inside 8-case batches to stay comfortably under Cloudflare Workers' free-tier per-request subrequest cap, while interactive `/api/qa/ask` queries run with full `@cf/baai/bge-reranker-base` Stage-2 reranking enabled.
- **Regex + Prompt-Boundary Injection Defense:** Pattern detection (`_INJECTION_PATTERNS` / `INJECTION_PATTERNS`) combined with `<source_passage>` XML isolation raises robustness significantly, though determined adversarial attacks remain an ongoing security boundary in LLM systems.

---

## Document tags & Passages Reader Reference

| Request | Result |
| --- | --- |
| `PUT /api/documents/:id/tags` with `{"tags":["policy","review"]}` | Saves up to 12 trimmed unique tags (1–32 chars) in `documents.tags` |
| `GET /api/documents?tag=policy` | Filters visible documents by tag case-insensitively |
| `GET /api/documents/:id/passages?offset=0` | Bounded 8-passage reader using `idx_reader_passages(document_id, chunk_index)` (`LIMIT 9` lookahead, zero AI calls) |
| Invalid offset / Unauthorized or unknown ID | HTTP `400` / `404` |

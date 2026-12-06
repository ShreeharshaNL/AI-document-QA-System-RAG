# AI Document Q&A System (RAG)

[![Live System](https://img.shields.io/badge/Live%20RAG-rag.shreeharsha.online-blue?style=for-the-badge&logo=cloudflare)](https://rag.shreeharsha.online)
[![Build Status](https://img.shields.io/badge/Build-Passing-brightgreen?style=for-the-badge&logo=githubactions)](https://github.com/ShreeharshaNL/AI-document-QA-System-RAG)
[![pgvector](https://img.shields.io/badge/Vector%20DB-pgvector%20%7C%20D1-green?style=for-the-badge)](https://github.com/pgvector/pgvector)

An end-to-end Retrieval-Augmented Generation (RAG) platform built with **Python, FastAPI, PostgreSQL (`pgvector`), Docker, and Cloudflare Workers AI (Llama 3.1 & BGE Embeddings)**.

Allows users to upload technical and legal documents, automatically segments text into overlapping chunk embeddings, conducts sub-millisecond vector similarity search, and generates grounded answers citing specific page numbers and paragraphs.

Deployed live on Cloudflare Edge at **[https://rag.shreeharsha.online](https://rag.shreeharsha.online)**.

## RAG Pipeline Architecture

```mermaid
flowchart TD
    subgraph Ingestion Pipeline
        A[User Uploads PDF] --> B[Text Extraction / pypdf]
        B --> C[Sliding Window Chunking<br/>300 tokens + 50 overlap]
        C --> D[Embedding Model<br/>bge-small-en-v1.5 / 384 dim]
        D --> E[(pgvector / D1 Vector Store)]
    end

    subgraph Query & Generation Pipeline
        Q[User Question] --> QE[Generate Query Vector]
        QE --> Sim[Cosine Similarity Search<br/>chunk.embedding <=> query_vec]
        E -->|Retrieve Top-K Contexts| Sim
        Sim --> Ground[Prompt Augmentation with<br/>Exact Source Citations]
        Ground --> LLM[LLM Generator<br/>Llama 3.1 8B Instruct]
        LLM --> Out[Grounded Answer +<br/>Source-Cited References]
    end
```

## Key Technical Capabilities

- **Sub-50ms Vector Retrieval:** Uses cosine distance indexing over dense 384-dimensional embedding spaces.
- **Hallucination Prevention:** Enforces strict prompt grounding where responses are generated strictly based on retrieved context chunks.
- **Auditable Source Citations:** Every answer references exact chunk index, page number, quoted excerpt, and mathematical similarity score.
- **Asynchronous Document Ingestion:** Non-blocking async processing for multi-page PDF documents.
- **Interactive Live Edge Interface:** Explore sample documents, run live queries, and inspect cosine similarity matches live at [rag.shreeharsha.online](https://rag.shreeharsha.online).

## Running Locally

### 1. Start Database & FastAPI Service via Docker Compose
```bash
git clone https://github.com/ShreeharshaNL/AI-document-QA-System-RAG.git
cd AI-document-QA-System-RAG

docker compose up --build
```

- FastAPI Interactive Swagger Docs: `http://localhost:8000/docs`
- PostgreSQL with pgvector: `localhost:5433`

### 2. Manual Setup
```bash
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000
```



## Document tags

Add up to 12 case-insensitive unique tags to a document from its library card. Select a tag chip to filter the library by that exact tag, and select it again to clear the filter. Text search also checks tags.

| Request | Result |
| --- | --- |
| `PUT /api/documents/:id/tags` with `{"tags":["policy","review"]}` | Saves the trimmed tag list and returns the document ID and saved tags. |
| `GET /api/documents?tag=policy` | Returns documents whose tags match `policy`, case-insensitively. |
| Invalid tag list | HTTP 400. |
| Unknown document ID | HTTP 404. |

Each tag contains 1 to 32 characters. D1 stores the tags as JSON text in the additive `migrations/0002_document_tags.sql` migration. Apply it with `npx wrangler d1 migrations apply rag-system-db --remote`. This feature follows the use of document tags for archive organization and filtering described in [Paperless-ngx](https://docs.paperless-ngx.com/usage/).

## Document passages

A library card opens a paginated reader with source page, passage number, and extracted text. This reads the chunk text already stored during indexing and does not call the embedding or generation models.

| Request | Result |
| --- | --- |
| `GET /api/documents/:id/passages?offset=0` | Up to eight passages ordered by chunk index. Each entry has `page_number`, `chunk_index`, and `content`. |
| Next page | Pass the previous `nextOffset` as `offset`. The last page returns `nextOffset: null`. |
| Invalid offset | HTTP 400. |
| Unknown document ID | HTTP 404. |

D1 uses `idx_reader_passages(document_id, chunk_index)` for passage lookups. Apply the migration with `npx wrangler d1 migrations apply rag-system-db --remote`. See [Paperless-ngx's document viewer](https://aws.try.ndx.digital.cabinet-office.gov.uk/walkthroughs/paperless-ngx/step-3/) for the source reading and search inspiration.

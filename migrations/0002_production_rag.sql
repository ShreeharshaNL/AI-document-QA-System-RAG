-- Production Aura RAG Schema Upgrade: Auth, Collections, FTS5 BM25, Async Jobs, Conversations & Eval Metrics

ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'USER';

ALTER TABLE documents ADD COLUMN collection_id TEXT NOT NULL DEFAULT 'col-public-demo';
ALTER TABLE documents ADD COLUMN content_hash TEXT;
ALTER TABLE documents ADD COLUMN page_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE documents ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public_demo';
ALTER TABLE documents ADD COLUMN injection_flagged INTEGER NOT NULL DEFAULT 0;

ALTER TABLE document_chunks ADD COLUMN user_id TEXT NOT NULL DEFAULT 'usr-demo';
ALTER TABLE document_chunks ADD COLUMN collection_id TEXT NOT NULL DEFAULT 'col-public-demo';
ALTER TABLE document_chunks ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public_demo';
ALTER TABLE document_chunks ADD COLUMN char_start INTEGER NOT NULL DEFAULT 0;
ALTER TABLE document_chunks ADD COLUMN char_end INTEGER NOT NULL DEFAULT 0;
ALTER TABLE document_chunks ADD COLUMN injection_flagged INTEGER NOT NULL DEFAULT 0;

ALTER TABLE qa_history ADD COLUMN user_id TEXT;
ALTER TABLE qa_history ADD COLUMN conversation_id TEXT;
ALTER TABLE qa_history ADD COLUMN rewritten_query TEXT;
ALTER TABLE qa_history ADD COLUMN abstained INTEGER NOT NULL DEFAULT 0;
ALTER TABLE qa_history ADD COLUMN generation_mode TEXT;

CREATE TABLE IF NOT EXISTS collections (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'private',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ingestion_jobs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    document_id TEXT,
    filename TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'QUEUED',
    progress_pct INTEGER NOT NULL DEFAULT 0,
    total_chunks INTEGER NOT NULL DEFAULT 0,
    processed_chunks INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS eval_runs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    dataset_name TEXT NOT NULL,
    total_cases INTEGER NOT NULL,
    recall_at_k REAL NOT NULL,
    mrr REAL NOT NULL,
    citation_accuracy REAL NOT NULL,
    faithfulness REAL NOT NULL,
    abstention_accuracy REAL NOT NULL,
    injection_block_rate REAL NOT NULL,
    p50_latency_ms REAL NOT NULL,
    p95_latency_ms REAL NOT NULL,
    details_json TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS rate_limits (
    bucket_key TEXT PRIMARY KEY,
    window_start INTEGER NOT NULL,
    request_count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_docs_user_hash ON documents(user_id, content_hash);
CREATE INDEX IF NOT EXISTS idx_docs_col ON documents(collection_id, visibility);
CREATE INDEX IF NOT EXISTS idx_chunks_vis ON document_chunks(visibility, user_id);
CREATE INDEX IF NOT EXISTS idx_jobs_user ON ingestion_jobs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_qa_conv ON qa_history(conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_eval_user ON eval_runs(user_id, created_at DESC);

-- Full-Text Search (BM25) over document_chunks
CREATE VIRTUAL TABLE IF NOT EXISTS document_chunks_fts USING fts5(
    chunk_id UNINDEXED,
    document_id UNINDEXED,
    user_id UNINDEXED,
    visibility UNINDEXED,
    content
);

INSERT INTO document_chunks_fts(chunk_id, document_id, user_id, visibility, content)
SELECT id, document_id, user_id, visibility, content FROM document_chunks
WHERE id NOT IN (SELECT chunk_id FROM document_chunks_fts);

CREATE TRIGGER IF NOT EXISTS chunks_fts_ai AFTER INSERT ON document_chunks BEGIN
    INSERT INTO document_chunks_fts(chunk_id, document_id, user_id, visibility, content)
    VALUES (NEW.id, NEW.document_id, NEW.user_id, NEW.visibility, NEW.content);
END;

CREATE TRIGGER IF NOT EXISTS chunks_fts_ad AFTER DELETE ON document_chunks BEGIN
    DELETE FROM document_chunks_fts WHERE chunk_id = OLD.id;
END;

INSERT OR IGNORE INTO users (id, name, email, tier, password_hash, role)
VALUES ('usr-demo', 'Demo Reviewer', 'demo@shreeharsha.online', 'DEMO', NULL, 'DEMO');

INSERT OR IGNORE INTO collections (id, user_id, name, visibility)
VALUES ('col-public-demo', 'usr-demo', 'Shared Public Library', 'public_demo');

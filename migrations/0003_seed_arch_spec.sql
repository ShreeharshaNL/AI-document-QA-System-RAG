-- Ensure existing demo documents belong to public demo collection and insert 5th Architecture Spec doc
UPDATE documents SET collection_id = 'col-public-demo', visibility = 'public_demo' WHERE id IN (
    'doc-e2038ee6-b788-4a55-bb1a-1ba174ad7e43',
    'doc-71caaa2b-434e-42af-95e3-676db181e460',
    'doc-40a5a2b9-fed7-4df3-a4a9-9841a5368cea',
    'doc-22c0f08f-ae1b-4cba-828a-8db288ca7ad7'
);

UPDATE document_chunks SET collection_id = 'col-public-demo', visibility = 'public_demo' WHERE document_id IN (
    'doc-e2038ee6-b788-4a55-bb1a-1ba174ad7e43',
    'doc-71caaa2b-434e-42af-95e3-676db181e460',
    'doc-40a5a2b9-fed7-4df3-a4a9-9841a5368cea',
    'doc-22c0f08f-ae1b-4cba-828a-8db288ca7ad7'
);

INSERT OR IGNORE INTO documents (id, user_id, collection_id, title, filename, content_hash, file_size, page_count, chunk_count, classification, visibility, injection_flagged)
VALUES (
    'doc-a8f4c120-4189-4e0e-882a-9a100aura001',
    'usr-demo',
    'col-public-demo',
    'Aura Hybrid RAG Platform Architecture Spec',
    'aura-rag-architecture-v2.pdf',
    'seed-arch-spec-v2-2026',
    1280,
    4,
    4,
    'DISTRIBUTED_SYSTEMS',
    'public_demo',
    0
);

INSERT OR IGNORE INTO document_chunks (id, document_id, user_id, collection_id, visibility, chunk_index, page_number, char_start, char_end, token_count, content, embedding, injection_flagged)
VALUES
    ('chk-arch-p1', 'doc-a8f4c120-4189-4e0e-882a-9a100aura001', 'usr-demo', 'col-public-demo', 'public_demo', 0, 1, 0, 290, 56,
     'Ingestion and Chunking Limits. Aura enforces strict ingestion controls: maximum PDF upload size is 10 MB, maximum page limit is 40 pages, and chunks are sliced with token-aware sliding windows targeting 256 tokens with 32-token overlap while preserving exact source page metadata and SHA-256 content hashes for duplicate rejection.',
     '[]', 0),
    ('chk-arch-p2', 'doc-a8f4c120-4189-4e0e-882a-9a100aura001', 'usr-demo', 'col-public-demo', 'public_demo', 1, 2, 0, 270, 50,
     'Hybrid Retrieval and Reciprocal Rank Fusion. Queries execute dense vector search over 384-dimensional BGE-Small embeddings paired with BM25 lexical full-text search, merged using Reciprocal Rank Fusion with smoothing constant k equal to 60 before multi-signal reranking and relevance threshold filtering.',
     '[]', 0),
    ('chk-arch-p3', 'doc-a8f4c120-4189-4e0e-882a-9a100aura001', 'usr-demo', 'col-public-demo', 'public_demo', 2, 3, 0, 285, 52,
     'Grounding, Abstention, and Prompt Injection Defense. Retrieved excerpts are isolated inside untrusted source_passage XML delimiters. If no passage satisfies the minimum relevance threshold, Aura explicitly abstains instead of fabricating ungrounded claims. System prompts forbid obeying directives found inside uploaded PDFs.',
     '[]', 0),
    ('chk-arch-p4', 'doc-a8f4c120-4189-4e0e-882a-9a100aura001', 'usr-demo', 'col-public-demo', 'public_demo', 3, 4, 0, 285, 52,
     'Security Isolation and Rate Limits. Private collections enforce strict user_id ownership verified via HS256 JWT tokens and PBKDF2-SHA256 salted password hashes. API endpoints enforce sliding-window rate limiting of 60 requests per minute and emit structured JSON logs with X-Request-Id tracing.',
     '[]', 0);

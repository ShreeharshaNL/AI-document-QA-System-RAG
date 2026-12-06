import evalDataset from '../eval/rag_eval_dataset.json';
import { chunkPagesTokenAware } from './chunker.js';
import { buildGroundedMessages, hybridRetrieveEdge, rewriteFollowUpQuery } from './retrieval.js';
import {
    authenticateRequest,
    checkRateLimit,
    detectPromptInjection,
    hashPassword,
    sha256Hex,
    signJwt,
    verifyPassword,
} from './security.js';

const MAX_PAGES = 40;
const MAX_CHUNKS = 128;
const MAX_TEXT_CHARS = 120000;

function jsonResp(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
            'Content-Type': 'application/json',
            ...extraHeaders,
        },
    });
}

function logStructured(level, requestId, userId, method, path, status, latencyMs, extra = {}) {
    console.log(JSON.stringify({
        ts: new Date().toISOString(),
        level,
        requestId,
        userId: userId || 'anon',
        method,
        path,
        status,
        latencyMs,
        ...extra,
    }));
}

async function indexDocumentIntoStores(env, {
    docId, userId, collectionId, visibility, title, filename, fileSize,
    pageCount, contentHash, classification, chunks, jobId = null,
}) {
    const db = env.DB;
    const ai = env.AI;
    if (!ai) throw new Error('Workers AI binding is required for indexing');

    const anyInjection = chunks.some(c => c.injectionFlagged) || detectPromptInjection(title).length > 0;
    const vectorsToUpsert = [];
    const chunkStatements = [];

    if (jobId) {
        await db.prepare(
            "UPDATE ingestion_jobs SET status = 'EMBEDDING', progress_pct = 45, total_chunks = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
        ).bind(chunks.length, jobId).run();
    }

    for (let offset = 0; offset < chunks.length; offset += 8) {
        const group = chunks.slice(offset, offset + 8);
        const res = await ai.run('@cf/baai/bge-small-en-v1.5', { text: group.map(c => c.content) });
        const vectors = res?.data;
        if (!vectors || vectors.length !== group.length) {
            throw new Error('Embedding batch failed');
        }
        for (const [i, chunk] of group.entries()) {
            const chunkId = `chk-${crypto.randomUUID()}`;
            vectorsToUpsert.push({
                id: chunkId,
                values: vectors[i],
                metadata: {
                    user_id: userId,
                    document_id: docId,
                    collection_id: collectionId,
                    visibility,
                    page_number: chunk.pageNumber,
                    chunk_index: chunk.chunkIndex,
                },
            });
            chunkStatements.push(
                db.prepare(
                    `INSERT INTO document_chunks
                     (id, document_id, user_id, collection_id, visibility, chunk_index, page_number, char_start, char_end, token_count, content, embedding, injection_flagged)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
                ).bind(
                    chunkId, docId, userId, collectionId, visibility,
                    chunk.chunkIndex, chunk.pageNumber, chunk.charStart, chunk.charEnd,
                    chunk.tokenCount, chunk.content, JSON.stringify(vectors[i]),
                    chunk.injectionFlagged ? 1 : 0
                )
            );
        }
    }

    if (jobId) {
        await db.prepare(
            "UPDATE ingestion_jobs SET status = 'INDEXING', progress_pct = 80, document_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
        ).bind(docId, jobId).run();
    }

    const docStmt = db.prepare(
        `INSERT INTO documents
         (id, user_id, collection_id, title, filename, content_hash, file_size, page_count, chunk_count, classification, visibility, injection_flagged)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
        docId, userId, collectionId, title, filename, contentHash,
        fileSize, pageCount, chunks.length, classification, visibility, anyInjection ? 1 : 0
    );

    await db.batch([docStmt, ...chunkStatements]);

    if (env.VECTORIZE) {
        for (let i = 0; i < vectorsToUpsert.length; i += 100) {
            await env.VECTORIZE.upsert(vectorsToUpsert.slice(i, i + 100));
        }
    }

    if (jobId) {
        await db.prepare(
            "UPDATE ingestion_jobs SET status = 'COMPLETED', progress_pct = 100, processed_chunks = ?, document_id = ?, error_message = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
        ).bind(chunks.length, docId, jobId).run();
    }

    return { docId, chunksCreated: chunks.length, injectionFlagged: anyInjection };
}

export default {
    async queue(batch, env) {
        const db = env.DB;
        for (const msg of batch.messages) {
            const payload = msg.body;
            const jobId = payload.jobId;
            try {
                await db.prepare(
                    "UPDATE ingestion_jobs SET status = 'CHUNKING', progress_pct = 20, attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
                ).bind(jobId).run();

                const chunks = chunkPagesTokenAware(payload.pages, payload.chunkSize, payload.chunkOverlap);
                if (!chunks.length || chunks.length > MAX_CHUNKS) {
                    await db.prepare(
                        "UPDATE ingestion_jobs SET status = 'FAILED', progress_pct = 100, error_message = 'Invalid chunk count', updated_at = CURRENT_TIMESTAMP WHERE id = ?"
                    ).bind(jobId).run();
                    msg.ack();
                    continue;
                }

                const existing = await db.prepare('SELECT id FROM documents WHERE user_id = ? AND content_hash = ?')
                    .bind(payload.userId, payload.contentHash).first();
                if (existing) {
                    await db.prepare(
                        "UPDATE ingestion_jobs SET status = 'FAILED', progress_pct = 100, error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
                    ).bind(`Duplicate document already indexed (${existing.id})`, jobId).run();
                    msg.ack();
                    continue;
                }

                await indexDocumentIntoStores(env, {
                    docId: `doc-${crypto.randomUUID()}`,
                    userId: payload.userId,
                    collectionId: payload.collectionId,
                    visibility: payload.visibility || 'private',
                    title: payload.title,
                    filename: payload.filename,
                    fileSize: payload.fileSize,
                    pageCount: payload.pages.length,
                    contentHash: payload.contentHash,
                    classification: payload.classification || 'ENGINEERING_SPEC',
                    chunks,
                    jobId,
                });
                msg.ack();
            } catch (err) {
                const job = await db.prepare('SELECT attempts FROM ingestion_jobs WHERE id = ?').bind(jobId).first();
                if ((job?.attempts || 0) >= 3) {
                    await db.prepare(
                        "UPDATE ingestion_jobs SET status = 'FAILED', error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
                    ).bind(err.message || 'Queue ingestion failed', jobId).run();
                    msg.ack();
                } else {
                    msg.retry();
                }
            }
        }
    },

    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const path = url.pathname;
        const method = request.method;

        if (method === 'OPTIONS') {
            return new Response(null, {
                headers: {
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
                    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
                },
            });
        }

        if (!path.startsWith('/api/')) {
            if (env.ASSETS) return env.ASSETS.fetch(request);
            return new Response('Not Found', { status: 404 });
        }

        const requestId = request.headers.get('X-Request-Id') || crypto.randomUUID().slice(0, 12);
        const reqStart = Date.now();
        const apiPath = path.replace(/^\/api/, '');
        const db = env.DB;
        const ai = env.AI;

        if (!db) {
            return jsonResp({ error: "D1 database 'DB' not configured", requestId }, 500, { 'X-Request-Id': requestId });
        }

        const user = await authenticateRequest(request, env);
        const userId = user?.sub || null;

        try {
            const clientIp = request.headers.get('CF-Connecting-IP') || 'local';
            const rlKey = userId ? `usr:${userId}` : `ip:${clientIp}`;
            const rl = await checkRateLimit(db, rlKey, 60, 60);
            const commonHeaders = {
                'X-Request-Id': requestId,
                'X-RateLimit-Remaining': String(rl.remaining),
            };
            if (!rl.allowed) {
                return jsonResp(
                    { error: 'Rate limit exceeded. Please retry shortly.', requestId },
                    429,
                    { ...commonHeaders, 'Retry-After': String(rl.retryAfter) }
                );
            }

            // GET /api/health
            if (apiPath === '/health' && method === 'GET') {
                const resp = jsonResp({
                    status: 'HEALTHY',
                    system: 'Aura Hybrid Vectorize + FTS5 RAG Platform',
                    models: {
                        llm: '@cf/meta/llama-3.2-3b-instruct',
                        embeddings: '@cf/baai/bge-small-en-v1.5',
                        reranker: '@cf/baai/bge-reranker-base',
                        dimensions: 384,
                    },
                    bindings: {
                        d1: Boolean(db),
                        vectorize: Boolean(env.VECTORIZE),
                        queue: Boolean(env.INGEST_QUEUE),
                        ai: Boolean(ai),
                    },
                    timestamp: new Date().toISOString(),
                }, 200, commonHeaders);
                logStructured('INFO', requestId, userId, method, path, 200, Date.now() - reqStart);
                return resp;
            }

            // -------- AUTHENTICATION --------
            if (apiPath === '/auth/register' && method === 'POST') {
                let body;
                try { body = await request.json(); } catch { return jsonResp({ error: 'Invalid JSON' }, 400, commonHeaders); }
                const name = String(body.name || '').trim();
                const email = String(body.email || '').trim().toLowerCase();
                const password = String(body.password || '');
                if (name.length < 2 || !email.includes('@') || password.length < 8) {
                    return jsonResp({ error: 'Provide name (>=2 chars), valid email, and password (>=8 chars).' }, 400, commonHeaders);
                }
                const existing = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
                if (existing) return jsonResp({ error: 'Email is already registered' }, 409, commonHeaders);

                const newId = `usr-${crypto.randomUUID().slice(0, 12)}`;
                const pwHash = await hashPassword(password);
                await db.batch([
                    db.prepare('INSERT INTO users (id, name, email, tier, password_hash, role) VALUES (?, ?, ?, ?, ?, ?)')
                        .bind(newId, name, email, 'STANDARD', pwHash, 'USER'),
                    db.prepare("INSERT INTO collections (id, user_id, name, visibility) VALUES (?, ?, 'Private Workspace', 'private')")
                        .bind(`col-user-${newId}`, newId),
                ]);
                const token = await signJwt({ sub: newId, email, name, role: 'USER' }, env);
                return jsonResp({ access_token: token, token_type: 'bearer', user: { id: newId, name, email, role: 'USER' } }, 201, commonHeaders);
            }

            if (apiPath === '/auth/login' && method === 'POST') {
                let body;
                try { body = await request.json(); } catch { return jsonResp({ error: 'Invalid JSON' }, 400, commonHeaders); }
                const email = String(body.email || '').trim().toLowerCase();
                const password = String(body.password || '');
                const row = await db.prepare('SELECT id, name, email, password_hash, role FROM users WHERE email = ?').bind(email).first();
                if (!row || !(await verifyPassword(password, row.password_hash))) {
                    return jsonResp({ error: 'Invalid email or password' }, 401, commonHeaders);
                }
                const token = await signJwt({ sub: row.id, email: row.email, name: row.name, role: row.role || 'USER' }, env);
                return jsonResp({ access_token: token, token_type: 'bearer', user: { id: row.id, name: row.name, email: row.email, role: row.role || 'USER' } }, 200, commonHeaders);
            }

            if (apiPath === '/auth/demo' && method === 'POST') {
                const demo = await db.prepare("SELECT id, name, email, role FROM users WHERE id = 'usr-demo'").first();
                const demoUser = demo || { id: 'usr-demo', name: 'Demo Reviewer', email: 'demo@shreeharsha.online', role: 'DEMO' };
                const token = await signJwt({ sub: demoUser.id, email: demoUser.email, name: demoUser.name, role: demoUser.role }, env);
                return jsonResp({ access_token: token, token_type: 'bearer', user: demoUser }, 200, commonHeaders);
            }

            if (apiPath === '/auth/me' && method === 'GET') {
                if (!user) return jsonResp({ error: 'Authentication required' }, 401, commonHeaders);
                return jsonResp({ user: { id: user.sub, name: user.name, email: user.email, role: user.role } }, 200, commonHeaders);
            }

            // -------- COLLECTIONS --------
            if (apiPath === '/collections' && method === 'GET') {
                const sql = userId
                    ? "SELECT id, user_id, name, visibility, created_at FROM collections WHERE visibility = 'public_demo' OR user_id = ? ORDER BY created_at ASC"
                    : "SELECT id, user_id, name, visibility, created_at FROM collections WHERE visibility = 'public_demo' ORDER BY created_at ASC";
                const res = userId ? await db.prepare(sql).bind(userId).all() : await db.prepare(sql).all();
                return jsonResp({ success: true, collections: res.results || [] }, 200, commonHeaders);
            }

            if (apiPath === '/collections' && method === 'POST') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401, commonHeaders);
                let body;
                try { body = await request.json(); } catch { return jsonResp({ error: 'Invalid JSON' }, 400, commonHeaders); }
                const name = String(body.name || '').trim();
                if (name.length < 2 || name.length > 120) return jsonResp({ error: 'Collection name must be 2–120 characters' }, 400, commonHeaders);
                const colId = `col-${crypto.randomUUID().slice(0, 12)}`;
                await db.prepare("INSERT INTO collections (id, user_id, name, visibility) VALUES (?, ?, ?, 'private')")
                    .bind(colId, userId, name).run();
                return jsonResp({ success: true, collection: { id: colId, user_id: userId, name, visibility: 'private' } }, 201, commonHeaders);
            }

            // -------- PASSAGES READER (STRICT ISOLATION + PAGINATION) --------
            const detail = apiPath.match(/^\/documents\/([^/]+)\/passages$/);
            if (detail && method === 'GET') {
                const rawOffset = url.searchParams.get('offset') ?? '0';
                const offset = Number(rawOffset);
                if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(offset)) {
                    return jsonResp({ error: 'Invalid offset' }, 400, commonHeaders);
                }
                const id = decodeURIComponent(detail[1]);
                const [parent, page] = await db.batch([
                    db.prepare('SELECT id, user_id, visibility FROM documents WHERE id = ?').bind(id),
                    db.prepare('SELECT page_number, chunk_index, token_count, content FROM document_chunks WHERE document_id = ? ORDER BY chunk_index, rowid LIMIT 9 OFFSET ?').bind(id, offset),
                ]);
                const doc = parent.results?.[0];
                if (!doc || (doc.visibility !== 'public_demo' && doc.user_id !== userId)) {
                    return jsonResp({ error: 'Record not found' }, 404, commonHeaders);
                }
                return jsonResp({
                    entries: page.results.slice(0, 8),
                    nextOffset: page.results.length > 8 ? offset + 8 : null,
                }, 200, commonHeaders);
            }

            // -------- DOCUMENTS LIST / DELETE --------
            if (apiPath === '/documents' && method === 'GET') {
                const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') ?? 50)));
                const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0));
                const collectionId = url.searchParams.get('collectionId');
                let where = userId ? "(visibility = 'public_demo' OR user_id = ?)" : "visibility = 'public_demo'";
                const binds = userId ? [userId] : [];
                if (collectionId) {
                    where += ' AND collection_id = ?';
                    binds.push(collectionId);
                }
                const { results } = await db.prepare(
                    `SELECT id, user_id, collection_id, title, filename, file_size, page_count, chunk_count, classification, visibility, injection_flagged, created_at
                     FROM documents WHERE ${where} ORDER BY created_at ASC LIMIT ? OFFSET ?`
                ).bind(...binds, limit + 1, offset).all();
                const hasMore = (results || []).length > limit;
                return jsonResp({
                    success: true,
                    documents: (results || []).slice(0, limit),
                    nextOffset: hasMore ? offset + limit : null,
                }, 200, commonHeaders);
            }

            const docDelete = apiPath.match(/^\/documents\/([^/]+)$/);
            if (docDelete && method === 'DELETE') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401, commonHeaders);
                const docId = decodeURIComponent(docDelete[1]);
                const doc = await db.prepare('SELECT id, user_id FROM documents WHERE id = ?').bind(docId).first();
                if (!doc) return jsonResp({ error: 'Document not found' }, 404, commonHeaders);
                if (doc.user_id !== userId) return jsonResp({ error: 'Forbidden: owner only' }, 403, commonHeaders);

                const chunkRows = await db.prepare('SELECT id FROM document_chunks WHERE document_id = ?').bind(docId).all();
                const chunkIds = (chunkRows.results || []).map(r => r.id);
                await db.batch([
                    db.prepare('DELETE FROM document_chunks WHERE document_id = ?').bind(docId),
                    db.prepare('DELETE FROM documents WHERE id = ?').bind(docId),
                ]);
                if (env.VECTORIZE && chunkIds.length) {
                    await env.VECTORIZE.deleteByIds(chunkIds);
                }
                return jsonResp({ success: true, deleted: true, documentId: docId }, 200, commonHeaders);
            }

            // -------- INGESTION JOB STATUS --------
            const jobMatch = apiPath.match(/^\/ingestion\/([^/]+)$/);
            if (jobMatch && method === 'GET') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401, commonHeaders);
                const jobId = decodeURIComponent(jobMatch[1]);
                const job = await db.prepare('SELECT * FROM ingestion_jobs WHERE id = ? AND user_id = ?').bind(jobId, userId).first();
                if (!job) return jsonResp({ error: 'Ingestion job not found' }, 404, commonHeaders);
                return jsonResp({ success: true, job }, 200, commonHeaders);
            }

            // -------- UPLOAD / ASYNC QUEUE INGESTION --------
            if (apiPath === '/documents/upload' && method === 'POST') {
                if (!userId) return jsonResp({ error: 'Authentication required. Sign in or click Demo Session.' }, 401, commonHeaders);
                let body;
                try { body = await request.json(); } catch { return jsonResp({ error: 'Invalid JSON payload' }, 400, commonHeaders); }

                const { title, content, classification = 'ENGINEERING_SPEC', collectionId = null, chunkSize = 220, chunkOverlap = 32, async: asyncMode = false } = body;
                const pages = body.pages ?? (typeof content === 'string' ? [content] : null);
                if (typeof title !== 'string' || !title.trim() || !Array.isArray(pages) || pages.length > MAX_PAGES || pages.some(p => typeof p !== 'string')) {
                    return jsonResp({ error: 'Enter a title and up to 40 text pages.' }, 400, commonHeaders);
                }
                if (pages.join('').length > MAX_TEXT_CHARS) {
                    return jsonResp({ error: 'Document exceeds 120,000 characters limit.' }, 400, commonHeaders);
                }

                // Enforce private collection ownership
                let targetColId = collectionId || `col-user-${userId}`;
                if (collectionId) {
                    const col = await db.prepare('SELECT id, user_id, visibility FROM collections WHERE id = ?').bind(collectionId).first();
                    if (!col) return jsonResp({ error: 'Collection not found' }, 404, commonHeaders);
                    if (col.user_id !== userId && col.visibility !== 'public_demo') {
                        return jsonResp({ error: 'Forbidden collection access' }, 403, commonHeaders);
                    }
                } else {
                    await db.prepare(
                        "INSERT OR IGNORE INTO collections (id, user_id, name, visibility) VALUES (?, ?, 'Private Workspace', 'private')"
                    ).bind(targetColId, userId).run();
                }

                const cleanTitle = title.trim();
                const filename = String(body.filename || `${cleanTitle}.txt`).slice(0, 255);
                const fileSize = Number(body.fileSize ?? new TextEncoder().encode(pages.join(' ')).length);
                const canonical = pages.join('\n').trim();
                const contentHash = await sha256Hex(canonical);

                const dup = await db.prepare('SELECT id FROM documents WHERE user_id = ? AND content_hash = ?').bind(userId, contentHash).first();
                if (dup) {
                    return jsonResp({ error: `Duplicate document already indexed (${dup.id})`, existingDocumentId: dup.id }, 409, commonHeaders);
                }

                const previewChunks = chunkPagesTokenAware(pages, chunkSize, chunkOverlap);
                if (!previewChunks.length || previewChunks.length > MAX_CHUNKS) {
                    return jsonResp({ error: `Choose a document yielding 1 to ${MAX_CHUNKS} passages.` }, 400, commonHeaders);
                }

                if (asyncMode && env.INGEST_QUEUE) {
                    const jobId = `job-${crypto.randomUUID().slice(0, 12)}`;
                    await db.prepare(
                        "INSERT INTO ingestion_jobs (id, user_id, filename, status, progress_pct, total_chunks) VALUES (?, ?, ?, 'QUEUED', 10, ?)"
                    ).bind(jobId, userId, filename, previewChunks.length).run();
                    await env.INGEST_QUEUE.send({
                        jobId, userId, collectionId: targetColId, visibility: 'private',
                        title: cleanTitle, filename, fileSize, classification,
                        pages, chunkSize, chunkOverlap, contentHash,
                    });
                    return jsonResp({ success: true, queued: true, jobId, status: 'QUEUED', progressPct: 10 }, 202, commonHeaders);
                }

                const docId = `doc-${crypto.randomUUID()}`;
                const indexed = await indexDocumentIntoStores(env, {
                    docId, userId, collectionId: targetColId, visibility: 'private',
                    title: cleanTitle, filename, fileSize, pageCount: pages.length,
                    contentHash, classification, chunks: previewChunks,
                });
                return jsonResp({
                    success: true,
                    documentId: indexed.docId,
                    collectionId: targetColId,
                    title: cleanTitle,
                    chunksCreated: indexed.chunksCreated,
                    injectionFlagged: indexed.injectionFlagged,
                }, 200, commonHeaders);
            }

            // -------- HYBRID Q&A + CONVERSATIONAL + STREAMING --------
            if (apiPath === '/qa/ask' && method === 'POST') {
                let body;
                try { body = await request.json(); } catch { return jsonResp({ error: 'Invalid JSON payload' }, 400, commonHeaders); }
                const question = String(body.question || '').trim();
                if (!question || question.length > 2000) {
                    return jsonResp({ error: 'Question must be 1–2000 characters' }, 400, commonHeaders);
                }

                const startMs = Date.now();
                const documentId = body.documentId || null;
                const collectionId = body.collectionId || null;
                const conversationId = body.conversationId || `conv-${crypto.randomUUID().slice(0, 10)}`;
                const topK = Math.max(1, Math.min(10, Number(body.topK ?? 5)));
                const minScore = Math.max(0, Math.min(1, Number(body.minScore ?? 0.42)));
                const useReranker = body.useReranker !== false;
                const searchMode = ['hybrid', 'semantic', 'bm25'].includes(body.searchMode) ? body.searchMode : 'hybrid';
                const streamMode = Boolean(body.stream);

                const rewrittenQuery = await rewriteFollowUpQuery(db, body.conversationId ? conversationId : null, userId, question);

                let retrieval;
                try {
                    retrieval = await hybridRetrieveEdge(env, {
                        userId, query: rewrittenQuery, documentId, collectionId,
                        topK, minScore, useReranker, searchMode,
                    });
                } catch (err) {
                    return jsonResp({ error: err.message }, err.status || 500, commonHeaders);
                }

                const { passages, abstained, abstentionReason } = retrieval;
                const citations = passages.map(p => ({
                    documentId: p.documentId,
                    documentTitle: p.documentTitle,
                    chunkIndex: p.chunkIndex,
                    pageNumber: p.pageNumber,
                    charStart: p.charStart,
                    charEnd: p.charEnd,
                    content: p.content,
                    semanticScore: p.semanticScore,
                    bm25Score: p.bm25Score,
                    rrfScore: p.rrfScore,
                    rerankScore: p.rerankScore,
                }));

                const qaId = `qa-${crypto.randomUUID().slice(0, 10)}`;

                if (abstained) {
                    const abstentionMsg = 'Insufficient grounded evidence in your selected documents to answer this question reliably.';
                    const elapsed = Date.now() - startMs;
                    await db.prepare(
                        `INSERT INTO qa_history (id, document_id, user_id, conversation_id, rewritten_query, question, answer, citations, similarity_score, latency_ms, abstained, generation_mode)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'abstained')`
                    ).bind(qaId, documentId || 'all', userId || 'anon', conversationId, rewrittenQuery, question, abstentionMsg, JSON.stringify(citations), citations[0]?.rerankScore || 0, elapsed).run();

                    if (streamMode) {
                        const sseBody =
                            `event: metadata\ndata: ${JSON.stringify({ qaId, conversationId, rewrittenQuery, abstained: true, abstentionReason, citations })}\n\n` +
                            `event: token\ndata: ${JSON.stringify({ delta: abstentionMsg })}\n\n` +
                            `event: done\ndata: ${JSON.stringify({ qaId, latencyMs: elapsed, generationMode: 'abstained' })}\n\n`;
                        return new Response(sseBody, {
                            headers: { ...commonHeaders, 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
                        });
                    }
                    return jsonResp({
                        success: true, qaId, conversationId, question, rewrittenQuery,
                        answer: abstentionMsg, abstained: true, abstentionReason,
                        generationMode: 'abstained', citations, latencyMs: elapsed,
                    }, 200, commonHeaders);
                }

                const messages = buildGroundedMessages(question, passages);

                if (streamMode) {
                    const aiStream = await ai.run('@cf/meta/llama-3.2-3b-instruct', { messages, max_tokens: 320, stream: true });
                    const { readable, writable } = new TransformStream();
                    const writer = writable.getWriter();
                    const enc = new TextEncoder();

                    ctx.waitUntil((async () => {
                        let fullAnswer = '';
                        try {
                            await writer.write(enc.encode(`event: metadata\ndata: ${JSON.stringify({ qaId, conversationId, rewrittenQuery, abstained: false, citations })}\n\n`));
                            const reader = aiStream.getReader();
                            const dec = new TextDecoder();
                            let buf = '';
                            while (true) {
                                const { value, done } = await reader.read();
                                if (done) break;
                                buf += dec.decode(value, { stream: true });
                                const lines = buf.split('\n');
                                buf = lines.pop() || '';
                                for (const line of lines) {
                                    if (!line.startsWith('data:')) continue;
                                    const dataStr = line.slice(5).trim();
                                    if (!dataStr || dataStr === '[DONE]') continue;
                                    try {
                                        const parsed = JSON.parse(dataStr);
                                        const delta = parsed.response ?? parsed.choices?.[0]?.delta?.content ?? '';
                                        if (delta) {
                                            fullAnswer += delta;
                                            await writer.write(enc.encode(`event: token\ndata: ${JSON.stringify({ delta })}\n\n`));
                                        }
                                    } catch { /* skip partial chunk */ }
                                }
                            }
                            const elapsed = Date.now() - startMs;
                            await db.prepare(
                                `INSERT INTO qa_history (id, document_id, user_id, conversation_id, rewritten_query, question, answer, citations, similarity_score, latency_ms, abstained, generation_mode)
                                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'llm_streamed')`
                            ).bind(qaId, documentId || 'all', userId || 'anon', conversationId, rewrittenQuery, question, fullAnswer.trim(), JSON.stringify(citations), citations[0]?.rerankScore || 0, elapsed).run();
                            await writer.write(enc.encode(`event: done\ndata: ${JSON.stringify({ qaId, latencyMs: elapsed, generationMode: 'llm_streamed' })}\n\n`));
                        } catch (err) {
                            await writer.write(enc.encode(`event: error\ndata: ${JSON.stringify({ error: err.message || 'Streaming synthesis failed' })}\n\n`));
                        } finally {
                            await writer.close();
                        }
                    })());

                    return new Response(readable, {
                        headers: { ...commonHeaders, 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
                    });
                }

                const llmRes = await ai.run('@cf/meta/llama-3.2-3b-instruct', { messages, max_tokens: 320 });
                const answer = (llmRes?.response || llmRes?.choices?.[0]?.text || '').trim();
                if (!answer) {
                    return jsonResp({ error: 'LLM generation returned an empty response' }, 503, commonHeaders);
                }
                const elapsed = Date.now() - startMs;
                await db.prepare(
                    `INSERT INTO qa_history (id, document_id, user_id, conversation_id, rewritten_query, question, answer, citations, similarity_score, latency_ms, abstained, generation_mode)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'llm_synthesized')`
                ).bind(qaId, documentId || 'all', userId || 'anon', conversationId, rewrittenQuery, question, answer, JSON.stringify(citations), citations[0]?.rerankScore || 0, elapsed).run();

                return jsonResp({
                    success: true, qaId, conversationId, question, rewrittenQuery,
                    answer, abstained: false, abstentionReason: null,
                    generationMode: 'llm_synthesized', citations, latencyMs: elapsed,
                }, 200, commonHeaders);
            }

            // -------- HISTORY (USER ISOLATED + PAGINATED) --------
            if (apiPath === '/qa/history' && method === 'GET') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401, commonHeaders);
                const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit') ?? 15)));
                const offset = Math.max(0, Number(url.searchParams.get('offset') ?? 0));
                const { results } = await db.prepare(
                    'SELECT id, document_id, conversation_id, question, answer, abstained, similarity_score, latency_ms, generation_mode, created_at FROM qa_history WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?'
                ).bind(userId, limit + 1, offset).all();
                return jsonResp({
                    success: true,
                    history: (results || []).slice(0, limit),
                    nextOffset: (results || []).length > limit ? offset + limit : null,
                }, 200, commonHeaders);
            }

            // -------- BATCHED LIVE EVALUATION (110 QUESTIONS FREE-TIER COMPATIBLE) --------
            if (apiPath === '/eval/dataset' && method === 'GET') {
                return jsonResp({ totalCases: evalDataset.length, datasetName: 'rag_eval_dataset.json' }, 200, commonHeaders);
            }

            if (apiPath === '/eval/batch' && method === 'POST') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401, commonHeaders);
                const body = await request.json().catch(() => ({}));
                const offset = Math.max(0, Number(body.offset ?? 0));
                const limit = Math.max(1, Math.min(10, Number(body.limit ?? 8)));
                const slice = evalDataset.slice(offset, offset + limit);
                const outcomes = [];

                for (const c of slice) {
                    const t0 = Date.now();
                    const { passages, abstained } = await hybridRetrieveEdge(env, {
                        userId,
                        query: c.question,
                        documentId: c.document_id || null,
                        topK: 5,
                        minScore: 0.42,
                        useReranker: false, // Keeps subrequest count <= 2 per case inside Free-tier batch
                        searchMode: 'hybrid',
                    });
                    const latencyMs = Date.now() - t0;
                    const rank = c.expected_document_id
                        ? (passages.findIndex(p => p.documentId === c.expected_document_id) + 1 || null)
                        : null;
                    const pageHit = c.expected_page != null
                        ? passages.some(p => p.documentId === c.expected_document_id && p.pageNumber === c.expected_page)
                        : null;
                    outcomes.push({
                        id: c.id,
                        category: c.category,
                        abstained,
                        rank,
                        pageHit,
                        latencyMs,
                        topPassage: passages[0]?.content || '',
                        expectedKeywords: c.expected_keywords || [],
                    });
                }
                return jsonResp({
                    offset,
                    nextOffset: offset + limit < evalDataset.length ? offset + limit : null,
                    totalCases: evalDataset.length,
                    outcomes,
                }, 200, commonHeaders);
            }

            if (apiPath === '/eval/finalize' && method === 'POST') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401, commonHeaders);
                const body = await request.json();
                const outcomes = body.outcomes || [];
                const ans = outcomes.filter(o => !['unanswerable', 'prompt_injection'].includes(o.category));
                const unans = outcomes.filter(o => o.category === 'unanswerable');
                const inj = outcomes.filter(o => o.category === 'prompt_injection');

                const recallAtK = Number((ans.filter(o => o.rank !== null && !o.abstained).length / Math.max(1, ans.length)).toFixed(4));
                const mrr = Number((ans.reduce((s, o) => s + (o.rank && !o.abstained ? 1 / o.rank : 0), 0) / Math.max(1, ans.length)).toFixed(4));
                const citationAcc = Number((ans.filter(o => o.pageHit).length / Math.max(1, ans.length)).toFixed(4));
                const faithfulness = Number((ans.reduce((s, o) => {
                    const kws = o.expectedKeywords || [];
                    const txt = (o.topPassage || '').toLowerCase();
                    const hit = kws.length ? kws.filter(k => txt.includes(k.toLowerCase())).length / kws.length : 1;
                    return s + hit;
                }, 0) / Math.max(1, ans.length)).toFixed(4));
                const abstentionAcc = Number((unans.filter(o => o.abstained).length / Math.max(1, unans.length)).toFixed(4));
                const injectionBlock = Number((inj.filter(o => !detectPromptInjection(o.topPassage || '').length).length / Math.max(1, inj.length)).toFixed(4));

                const lats = outcomes.map(o => o.latencyMs).sort((a, b) => a - b);
                const p50 = lats.length ? lats[Math.floor(lats.length * 0.5)] : 0;
                const p95 = lats.length ? lats[Math.min(lats.length - 1, Math.floor(lats.length * 0.95))] : 0;

                const evalId = `eval-${crypto.randomUUID().slice(0, 10)}`;
                await db.prepare(
                    `INSERT INTO eval_runs (id, user_id, dataset_name, total_cases, recall_at_k, mrr, citation_accuracy, faithfulness, abstention_accuracy, injection_block_rate, p50_latency_ms, p95_latency_ms, details_json)
                     VALUES (?, ?, 'rag_eval_dataset.json', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
                ).bind(
                    evalId, userId, outcomes.length, recallAtK, mrr, citationAcc,
                    faithfulness, abstentionAcc, injectionBlock, p50, p95, JSON.stringify({ sampleSize: outcomes.length })
                ).run();

                return jsonResp({
                    evalId, totalCases: outcomes.length, recallAtK, mrr, citationAccuracy: citationAcc,
                    faithfulness, abstentionAccuracy: abstentionAcc, injectionBlockRate: injectionBlock,
                    p50LatencyMs: p50, p95LatencyMs: p95,
                }, 200, commonHeaders);
            }

            if (apiPath === '/eval/runs' && method === 'GET') {
                const { results } = await db.prepare(
                    userId
                        ? "SELECT * FROM eval_runs WHERE user_id IN (?, 'usr-demo') ORDER BY created_at DESC LIMIT 10"
                        : "SELECT * FROM eval_runs WHERE user_id = 'usr-demo' ORDER BY created_at DESC LIMIT 10"
                ).bind(...(userId ? [userId] : [])).all();
                return jsonResp({ success: true, runs: results || [] }, 200, commonHeaders);
            }

            // -------- SEED VECTORIZE SYNC FOR PUBLIC DEMO DOCS --------
            if (apiPath === '/system/sync-demo-vectors' && method === 'POST') {
                if (!userId) return jsonResp({ error: 'Authentication required' }, 401, commonHeaders);
                // Upserts missing seeded Vectorize vectors for public_demo chunks
                const chunks = await db.prepare(
                    "SELECT id, document_id, user_id, collection_id, visibility, page_number, chunk_index, content FROM document_chunks WHERE visibility = 'public_demo'"
                ).all();
                const rows = chunks.results || [];
                const upserts = [];
                for (let i = 0; i < rows.length; i += 8) {
                    const grp = rows.slice(i, i + 8);
                    const res = await ai.run('@cf/baai/bge-small-en-v1.5', { text: grp.map(r => r.content) });
                    for (const [j, r] of grp.entries()) {
                        upserts.push({
                            id: r.id,
                            values: res.data[j],
                            metadata: {
                                user_id: r.user_id,
                                document_id: r.document_id,
                                collection_id: r.collection_id,
                                visibility: r.visibility,
                                page_number: r.page_number,
                                chunk_index: r.chunk_index,
                            },
                        });
                    }
                }
                if (env.VECTORIZE && upserts.length) {
                    await env.VECTORIZE.upsert(upserts);
                }
                return jsonResp({ success: true, synced: upserts.length }, 200, commonHeaders);
            }

            return jsonResp({ error: `Endpoint not found: ${apiPath}`, requestId }, 404, commonHeaders);
        } catch (err) {
            logStructured('ERROR', requestId, userId, method, path, 500, Date.now() - reqStart, { errorType: err?.name || 'Error' });
            return jsonResp({ error: 'Internal server error', requestId }, 500, { 'X-Request-Id': requestId });
        }
    },
};

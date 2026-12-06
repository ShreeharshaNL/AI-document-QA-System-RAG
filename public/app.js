function escapeText(value) {
    const span = document.createElement('span');
    span.textContent = value ?? '';
    return span.innerHTML.replaceAll('"', '&quot;');
}

let documents = [];
let collections = [];
let selectedDocumentId = null;
let selectedCollectionId = null;
let activeConversationId = null;
let authToken = localStorage.getItem('aura_jwt') || null;
let currentUser = null;

function authHeaders(extra = {}) {
    const h = { ...extra };
    if (authToken) h['Authorization'] = `Bearer ${authToken}`;
    return h;
}

function updateAuthUI() {
    const badge = document.getElementById('authStatusBadge');
    const demoBtn = document.getElementById('demoLoginBtn');
    const authBtn = document.getElementById('openAuthModalBtn');
    const logoutBtn = document.getElementById('logoutBtn');
    if (currentUser) {
        badge.textContent = `${currentUser.name} (${currentUser.role})`;
        demoBtn.hidden = true;
        authBtn.hidden = true;
        logoutBtn.hidden = false;
    } else {
        badge.textContent = 'Guest (Public Demo Library)';
        demoBtn.hidden = false;
        authBtn.hidden = false;
        logoutBtn.hidden = true;
    }
}

async function restoreSession() {
    if (!authToken) {
        currentUser = null;
        updateAuthUI();
        return;
    }
    try {
        const res = await fetch('/api/auth/me', { headers: authHeaders() });
        if (!res.ok) throw new Error('Session expired');
        const data = await res.json();
        currentUser = data.user;
    } catch {
        authToken = null;
        currentUser = null;
        localStorage.removeItem('aura_jwt');
    }
    updateAuthUI();
}

async function fetchCollections() {
    try {
        const res = await fetch('/api/collections', { headers: authHeaders() });
        const data = await res.json();
        if (data.success) {
            collections = data.collections || [];
            const colScope = document.getElementById('collectionScope');
            colScope.replaceChildren(
                new Option('All collections', ''),
                ...collections.map(c => new Option(`${c.name} (${c.visibility === 'private' ? 'Private' : 'Public'})`, c.id))
            );
            colScope.value = selectedCollectionId || '';

            const uploadCol = document.getElementById('docCollectionInput');
            const writable = collections.filter(c => c.visibility === 'private' || (currentUser && c.user_id === currentUser.id));
            uploadCol.replaceChildren(
                ...(writable.length
                    ? writable.map(c => new Option(c.name, c.id))
                    : [new Option('Private Workspace', '')])
            );
        }
    } catch (e) {
        console.error('Failed to load collections:', e);
    }
}

async function fetchDocuments() {
    try {
        const qs = new URLSearchParams({ limit: '100' });
        if (selectedCollectionId) qs.set('collectionId', selectedCollectionId);
        const res = await fetch(`/api/documents?${qs}`, { headers: authHeaders() });
        const data = await res.json();
        if (data.success) {
            documents = data.documents || [];
            renderDocuments();
            const scope = document.getElementById('scope');
            scope.replaceChildren(
                new Option('All accessible documents', ''),
                ...documents.map(doc => new Option(`${doc.title}${doc.visibility === 'private' ? ' [Private]' : ''}`, doc.id))
            );
            scope.value = selectedDocumentId || '';
        }
    } catch (e) {
        console.error('Failed to load documents:', e);
    }
}

const listQuery = document.getElementById('listQuery');
listQuery.addEventListener('input', renderDocuments);

function renderDocuments() {
    const container = document.getElementById('documentsList');
    const query = listQuery.value.trim().toLowerCase();
    const matches = documents.filter(doc => [doc.title, doc.filename, doc.classification, doc.visibility]
        .some(value => String(value ?? '').toLowerCase().includes(query)));
    document.getElementById('matchCount').textContent = `${matches.length} of ${documents.length} documents`;
    if (!matches.length) {
        container.innerHTML = `<div class="col-span-full text-center py-10 font-mono text-sm text-slate-400">${documents.length ? 'No matching documents.' : 'The library is empty.'}</div>`;
        return;
    }

    container.innerHTML = matches.map(doc => {
        const isOwner = currentUser && doc.user_id === currentUser.id;
        const visBadge = doc.visibility === 'private'
            ? '<span class="px-2 py-0.5 rounded-full font-bold bg-amber-50 text-amber-800 border border-amber-300">PRIVATE</span>'
            : '<span class="px-2 py-0.5 rounded-full font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">DEMO</span>';
        const injBadge = doc.injection_flagged
            ? '<span class="px-2 py-0.5 rounded-full font-bold bg-red-50 text-red-700 border border-red-200">SANITIZED</span>'
            : '';
        return `
        <div class="card-optimum p-6 space-y-4 flex flex-col justify-between">
            <div class="space-y-2">
                <div class="flex items-center justify-between gap-1 text-xs font-mono">
                    <div class="flex flex-wrap gap-1">
                        <span class="px-2.5 py-0.5 rounded-full font-bold bg-blue-50 text-blue-700 border border-blue-200">${escapeText(doc.classification)}</span>
                        ${visBadge}
                        ${injBadge}
                    </div>
                    <span class="text-slate-400">${doc.chunk_count} passages</span>
                </div>
                <h4 class="font-bold text-lg text-[#0f172a] leading-snug">${escapeText(doc.title)}</h4>
                <div class="text-xs text-slate-500 font-mono">${escapeText(doc.filename)} &bull; ${(doc.file_size / 1024).toFixed(1)} KB</div>
            </div>

            <div class="pt-3 border-t border-slate-100 flex items-center justify-between gap-2">
                <span class="text-xs text-slate-400 font-mono">${new Date(doc.created_at).toLocaleDateString()}</span>
                <button class="record-link" type="button" data-record="${escapeText(doc.id)}" data-name="${escapeText(doc.title)}">Read passages</button>
                ${isOwner ? `<button type="button" data-delete-doc="${escapeText(doc.id)}" class="text-xs font-mono text-red-700 underline">Delete</button>` : ''}
                <button data-document="${escapeText(doc.id)}" class="text-xs font-bold text-blue-600 hover:text-blue-800 transition">Ask about this &rarr;</button>
            </div>
        </div>
    `;
    }).join('');
}

document.getElementById('documentsList').addEventListener('click', async event => {
    const delBtn = event.target.closest('[data-delete-doc]');
    if (delBtn) {
        const docId = delBtn.dataset.deleteDoc;
        const res = await fetch(`/api/documents/${encodeURIComponent(docId)}`, {
            method: 'DELETE',
            headers: authHeaders(),
        });
        if (res.ok) {
            if (selectedDocumentId === docId) {
                selectedDocumentId = null;
                document.getElementById('scope').value = '';
            }
            await fetchDocuments();
        } else {
            const err = await res.json().catch(() => ({}));
            alert(err.error || 'Could not delete document');
        }
        return;
    }

    const doc = documents.find(item => item.id === event.target.closest('[data-document]')?.dataset.document);
    if (!doc) return;
    selectedDocumentId = doc.id;
    document.getElementById('scope').value = doc.id;
    const input = document.getElementById('questionInput');
    input.value = `Summarise ${doc.title}`;
    document.getElementById('search').scrollIntoView({ behavior: 'smooth' });
    input.focus();
});

document.getElementById('scope').onchange = e => { selectedDocumentId = e.target.value || null; };
document.getElementById('collectionScope').onchange = e => {
    selectedCollectionId = e.target.value || null;
    fetchDocuments();
};

window.setQuery = function(q) {
    document.getElementById('scope').value = '';
    selectedDocumentId = null;
    document.getElementById('questionInput').value = q;
    document.getElementById('search').scrollIntoView({ behavior: 'smooth' });
};

document.getElementById('resetConvBtn').addEventListener('click', () => {
    activeConversationId = null;
    const convBox = document.getElementById('conversationHistory');
    convBox.replaceChildren();
    convBox.hidden = true;
    document.getElementById('qaResultContainer').replaceChildren();
});

function renderQaCard({ answer, abstained, abstentionReason, citations, latencyMs, rewrittenQuery, generationMode }) {
    const resultBox = document.getElementById('qaResultContainer');
    const citationsHtml = citations && citations.length ? `
        <div class="pt-4 border-t border-slate-100 space-y-2">
            <div class="text-xs font-bold font-mono uppercase text-slate-400">Verifiable source passages</div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                ${citations.map(c => `
                    <div class="p-3 bg-slate-50 rounded-xl border border-slate-200/80 text-xs font-mono space-y-1">
                        <div class="flex items-center justify-between font-bold text-blue-700">
                            <span>${escapeText(c.documentTitle)} &middot; p. ${Number(c.pageNumber) || 1} &middot; #${Number(c.chunkIndex) + 1}</span>
                            <span class="text-emerald-600 font-extrabold">${((c.rerankScore ?? c.semanticScore ?? 0) * 100).toFixed(1)}%</span>
                        </div>
                        <div class="text-[11px] text-slate-500">Vec ${(c.semanticScore ?? 0).toFixed(2)} &middot; BM25 ${(c.bm25Score ?? 0).toFixed(2)} &middot; RRF ${(c.rrfScore ?? 0).toFixed(4)}</div>
                        <div class="text-slate-600">${escapeText(c.content || '')}</div>
                    </div>
                `).join('')}
            </div>
        </div>
    ` : '';

    const bannerClass = abstained ? 'border-amber-300 bg-amber-50/40' : 'border-blue-200';
    const labelText = abstained ? `ABSTAINED (${escapeText(abstentionReason || 'LOW_EVIDENCE')})` : `Answer · ${escapeText(generationMode || 'grounded')}`;

    resultBox.innerHTML = `
        <div class="card-optimum p-6 sm:p-8 space-y-4 ${bannerClass} shadow-md">
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 pb-3">
                <span class="font-mono text-xs font-bold ${abstained ? 'text-amber-800' : 'text-blue-600'} uppercase">${labelText}</span>
                <div class="flex items-center space-x-3 text-xs font-mono text-slate-500">
                    ${latencyMs != null ? `<span>Latency: <strong>${latencyMs}ms</strong></span>` : ''}
                    ${citations?.[0] ? `<span>Top rerank: <strong class="text-emerald-600">${((citations[0].rerankScore ?? 0) * 100).toFixed(1)}%</strong></span>` : ''}
                </div>
            </div>
            ${rewrittenQuery ? `<div class="text-xs font-mono text-slate-400">Query evaluated: ${escapeText(rewrittenQuery)}</div>` : ''}
            <div id="streamedAnswerBody" class="text-base text-slate-800 leading-relaxed font-sans space-y-2">${escapeText(answer).replace(/\n\n/g, '<br><br>')}</div>
            ${citationsHtml}
        </div>
    `;
}

document.getElementById('qaForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('questionInput');
    const question = input.value.trim();
    if (!question) return;

    const btn = document.getElementById('submitQuestionBtn');
    const badge = document.getElementById('qaStatusBadge');
    const resultBox = document.getElementById('qaResultContainer');
    const stream = document.getElementById('streamModeInput').checked;
    const payload = {
        question,
        documentId: selectedDocumentId,
        collectionId: selectedCollectionId,
        conversationId: activeConversationId,
        topK: Number(document.getElementById('topKInput').value || 5),
        minScore: Number(document.getElementById('minScoreInput').value || 0.42),
        useReranker: document.getElementById('useRerankerInput').checked,
        searchMode: document.getElementById('searchModeInput').value,
        stream,
    };

    btn.disabled = true;
    badge.innerText = stream ? 'Streaming…' : 'Retrieving…';
    badge.className = 'self-start sm:self-auto px-3 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-300 font-mono animate-pulse';

    try {
        const res = await fetch('/api/qa/ask', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(payload),
        });

        if (stream && res.ok && (res.headers.get('Content-Type') || '').includes('text/event-stream')) {
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let meta = {};
            let fullAnswer = '';
            let curEvent = 'message';

            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                    if (line.startsWith('event:')) {
                        curEvent = line.slice(6).trim();
                    } else if (line.startsWith('data:')) {
                        const dataObj = JSON.parse(line.slice(5).trim());
                        if (curEvent === 'metadata') {
                            meta = dataObj;
                            activeConversationId = meta.conversationId || activeConversationId;
                            renderQaCard({ ...meta, answer: '', latencyMs: null, generationMode: 'streaming' });
                        } else if (curEvent === 'token') {
                            fullAnswer += dataObj.delta || '';
                            const bodyEl = document.getElementById('streamedAnswerBody');
                            if (bodyEl) bodyEl.textContent = fullAnswer;
                        } else if (curEvent === 'done') {
                            badge.innerText = meta.abstained ? 'ABSTAINED' : `COMPLETED IN ${dataObj.latencyMs}MS`;
                            badge.className = meta.abstained
                                ? 'self-start sm:self-auto px-3 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-300 font-mono'
                                : 'self-start sm:self-auto px-3 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 font-mono';
                        } else if (curEvent === 'error') {
                            throw new Error(dataObj.error || 'Streaming synthesis error');
                        }
                    }
                }
            }
            return;
        }

        const data = await res.json();
        if (res.ok && data.success) {
            activeConversationId = data.conversationId || activeConversationId;
            badge.innerText = data.abstained ? 'ABSTAINED (LOW EVIDENCE)' : `COMPLETED IN ${data.latencyMs}MS`;
            badge.className = data.abstained
                ? 'self-start sm:self-auto px-3 py-1 rounded-full text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-300 font-mono'
                : 'self-start sm:self-auto px-3 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 font-mono';
            renderQaCard(data);
        } else {
            throw new Error(data.error || 'Failed to retrieve response');
        }
    } catch (err) {
        resultBox.innerHTML = `<div class="p-4 bg-red-50 text-red-700 rounded-xl border border-red-200 text-sm font-mono">Error: ${escapeText(err.message)}</div>`;
        badge.innerText = 'QUERY FAILED';
        badge.className = 'self-start sm:self-auto px-3 py-1 rounded-full text-xs font-semibold bg-red-50 text-red-700 border border-red-200 font-mono';
    } finally {
        btn.disabled = false;
    }
});

// Upload & Async Job Polling
const uploadModal = document.getElementById('uploadModal');
async function openUploadFlow() {
    if (!currentUser) {
        await signInDemo();
    }
    uploadModal.showModal();
}
document.getElementById('libraryUpload').onclick = openUploadFlow;
document.getElementById('openUploadModalBtn').onclick = openUploadFlow;
document.getElementById('closeUploadModalBtn').onclick = () => uploadModal.close();
document.getElementById('cancelUploadBtn').onclick = () => uploadModal.close();

async function pollIngestionJob(jobId, filename) {
    const card = document.getElementById('ingestionStatusCard');
    const titleEl = document.getElementById('jobTitle');
    const badge = document.getElementById('jobStageBadge');
    const bar = document.getElementById('jobProgressBar');
    const details = document.getElementById('jobDetails');
    card.hidden = false;
    titleEl.textContent = `Indexing ${filename}`;

    for (let i = 0; i < 40; i++) {
        const res = await fetch(`/api/ingestion/${encodeURIComponent(jobId)}`, { headers: authHeaders() });
        const data = await res.json();
        if (!res.ok || !data.job) break;
        const job = data.job;
        badge.textContent = job.status;
        bar.style.width = `${job.progress_pct || 10}%`;
        details.textContent = `Job ${job.id} · Attempt ${job.attempts || 1} · ${job.processed_chunks}/${job.total_chunks || '?'} chunks`;
        if (job.status === 'COMPLETED') {
            selectedDocumentId = job.document_id;
            await fetchDocuments();
            return;
        }
        if (job.status === 'FAILED') {
            details.textContent = `Failed: ${job.error_message || 'Unknown error'}`;
            return;
        }
        await new Promise(r => setTimeout(r, 800));
    }
}

document.getElementById('uploadForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = document.getElementById('docTitleInput').value.trim();
    const classification = document.getElementById('docClassInput').value;
    const collectionId = document.getElementById('docCollectionInput').value || null;
    const content = document.getElementById('docContentInput').value.trim();
    const chunkSize = Number(document.getElementById('chunkSizeInput').value || 220);
    const chunkOverlap = Number(document.getElementById('chunkOverlapInput').value || 32);
    const asyncMode = document.getElementById('asyncUploadInput').checked;
    const btn = document.getElementById('submitUploadBtn');
    const file = document.getElementById('pdfFile').files[0];

    if (!file && !content) { alert('Choose a PDF or paste some text.'); return; }
    btn.disabled = true;
    btn.innerText = 'Reading document…';

    try {
        const pages = file ? await (await import('./read-pdf.js')).readPdf(file) : undefined;
        btn.innerText = asyncMode ? 'Queueing job…' : 'Indexing passages…';
        const res = await fetch('/api/documents/upload', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
                title, classification, collectionId, content, pages,
                fileSize: file?.size, filename: file?.name || `${title}.txt`,
                chunkSize, chunkOverlap, async: asyncMode,
            }),
        });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || 'Upload failed');

        uploadModal.close();
        document.getElementById('uploadForm').reset();

        if (data.queued && data.jobId) {
            await pollIngestionJob(data.jobId, file?.name || title);
        } else {
            selectedDocumentId = data.documentId;
            await fetchDocuments();
            document.getElementById('questionInput').focus();
        }
    } catch (err) {
        alert('Upload failed: ' + err.message);
    } finally {
        btn.disabled = false;
        btn.innerText = 'Add document →';
    }
});

document.getElementById('pdfFile').onchange = event => {
    const file = event.target.files[0];
    const title = document.getElementById('docTitleInput');
    if (file && !title.value.trim()) title.value = file.name.replace(/\.pdf$/i, '');
};

// Auth Controls
async function signInDemo() {
    const res = await fetch('/api/auth/demo', { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.access_token) {
        authToken = data.access_token;
        currentUser = data.user;
        localStorage.setItem('aura_jwt', authToken);
        updateAuthUI();
        await Promise.all([fetchCollections(), fetchDocuments()]);
    }
}

document.getElementById('demoLoginBtn').addEventListener('click', signInDemo);
document.getElementById('logoutBtn').addEventListener('click', async () => {
    authToken = null;
    currentUser = null;
    selectedCollectionId = null;
    selectedDocumentId = null;
    localStorage.removeItem('aura_jwt');
    updateAuthUI();
    await Promise.all([fetchCollections(), fetchDocuments()]);
});

const authModal = document.getElementById('authModal');
document.getElementById('openAuthModalBtn').onclick = () => authModal.showModal();
document.getElementById('closeAuthModalBtn').onclick = () => authModal.close();

async function submitAuth(endpoint) {
    const errEl = document.getElementById('authFormError');
    errEl.hidden = true;
    const body = {
        name: document.getElementById('authNameInput').value.trim(),
        email: document.getElementById('authEmailInput').value.trim(),
        password: document.getElementById('authPasswordInput').value,
    };
    const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
        errEl.textContent = data.error || 'Authentication failed';
        errEl.hidden = false;
        return;
    }
    authToken = data.access_token;
    currentUser = data.user;
    localStorage.setItem('aura_jwt', authToken);
    authModal.close();
    updateAuthUI();
    await Promise.all([fetchCollections(), fetchDocuments()]);
}

document.getElementById('authForm').addEventListener('submit', e => { e.preventDefault(); submitAuth('/api/auth/login'); });
document.getElementById('registerBtn').addEventListener('click', () => submitAuth('/api/auth/register'));

document.getElementById('newCollectionBtn').addEventListener('click', async () => {
    if (!currentUser) await signInDemo();
    const name = prompt('Private collection name:');
    if (!name || !name.trim()) return;
    const res = await fetch('/api/collections', {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name: name.trim() }),
    });
    if (res.ok) await fetchCollections();
});

// Evaluation Dashboard
async function fetchEvalRuns() {
    try {
        const res = await fetch('/api/eval/runs', { headers: authHeaders() });
        const data = await res.json();
        const runs = data.runs || [];
        const statusEl = document.getElementById('evalStatusText');
        const grid = document.getElementById('evalMetricsGrid');
        if (!runs.length) {
            statusEl.textContent = 'No live evaluation runs saved yet. Click "Run 110-Q evaluation" to measure live retrieval, citations, abstention & latency.';
            grid.innerHTML = '';
            return;
        }
        const r = runs[0];
        statusEl.textContent = `Latest run ${r.id} · ${r.total_cases} cases (${r.dataset_name}) · ${new Date(r.created_at).toLocaleString()}`;
        const cards = [
            ['Recall@5', `${(r.recall_at_k * 100).toFixed(1)}%`],
            ['MRR', r.mrr.toFixed(3)],
            ['Citation Page Acc', `${(r.citation_accuracy * 100).toFixed(1)}%`],
            ['Faithfulness', `${(r.faithfulness * 100).toFixed(1)}%`],
            ['Abstention Acc', `${(r.abstention_accuracy * 100).toFixed(1)}%`],
            ['Injection Defense', `${(r.injection_block_rate * 100).toFixed(1)}%`],
            ['p50 / p95 Latency', `${r.p50_latency_ms} / ${r.p95_latency_ms} ms`],
        ];
        grid.innerHTML = cards.map(([k, v]) => `<div class="eval-stat"><span>${escapeText(k)}</span><strong>${escapeText(v)}</strong></div>`).join('');
    } catch (e) {
        console.error('Eval fetch error:', e);
    }
}

document.getElementById('runEvalBtn').addEventListener('click', async () => {
    const btn = document.getElementById('runEvalBtn');
    const statusEl = document.getElementById('evalStatusText');
    if (!currentUser) await signInDemo();
    btn.disabled = true;
    try {
        let offset = 0;
        const outcomes = [];
        while (offset !== null) {
            statusEl.textContent = `Running live Vectorize + FTS5 evaluation… (${outcomes.length} questions completed)`;
            const res = await fetch('/api/eval/batch', {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ offset, limit: 8 }),
            });
            const batch = await res.json();
            if (!res.ok) throw new Error(batch.error || 'Eval batch failed');
            outcomes.push(...(batch.outcomes || []));
            offset = batch.nextOffset;
        }
        await fetch('/api/eval/finalize', {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ outcomes }),
        });
        await fetchEvalRuns();
    } catch (err) {
        statusEl.textContent = `Evaluation failed: ${err.message}`;
    } finally {
        btn.disabled = false;
    }
});

document.addEventListener('DOMContentLoaded', async () => {
    await restoreSession();
    await Promise.all([fetchCollections(), fetchDocuments(), fetchEvalRuns()]);
});

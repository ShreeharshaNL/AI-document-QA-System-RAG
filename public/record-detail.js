const dialog = document.querySelector('#recordDetail');
const list = document.querySelector('#recordEntries');
const status = document.querySelector('#recordStatus');
const more = document.querySelector('#recordMore');
let recordId;
let nextOffset;
let pending;

async function loadEntries() {
    pending?.abort();
    const request = new AbortController();
    pending = request;
    more.disabled = true;
    status.textContent = 'Loading…';
    try {
        const token = localStorage.getItem('aura_jwt');
        const headers = token ? { Authorization: `Bearer ${token}` } : {};
        const response = await fetch(`/api/documents/${encodeURIComponent(recordId)}/passages?offset=${nextOffset}`, { signal: request.signal, headers });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (request.signal.aborted) return;
        for (const row of data.entries) {
            const item = document.createElement('li');
            const title = document.createElement('strong');
            const content = document.createElement('p');
            title.textContent = 'Page ' + row.page_number + ' · Passage ' + (Number(row.chunk_index) + 1);
            content.textContent = row.content;
            item.append(title, content);
            list.append(item);
        }
        nextOffset = data.nextOffset;
        more.hidden = nextOffset === null;
        more.textContent = 'Show more';
        status.textContent = list.children.length ? list.children.length + ' entries shown' : 'No passages have been indexed for this document.';
    } catch {
        if (request.signal.aborted) return;
        status.textContent = 'Could not load this record.';
        more.hidden = false;
        more.textContent = 'Retry';
    } finally {
        if (pending === request) more.disabled = false;
    }
}

document.addEventListener('click', event => {
    const button = event.target.closest('[data-record]');
    if (!button) return;
    recordId = button.dataset.record;
    nextOffset = 0;
    list.replaceChildren();
    more.hidden = true;
    document.querySelector('#recordName').textContent = button.dataset.name;
    dialog.showModal();
    loadEntries();
});
dialog.addEventListener('close', () => pending?.abort());
more.addEventListener('click', loadEntries);

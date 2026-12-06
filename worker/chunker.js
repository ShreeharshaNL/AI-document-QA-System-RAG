import { detectPromptInjection, sanitizePassageText } from './security.js';

export function tokenizeSubwordApprox(text) {
    const matches = [];
    const regex = /[A-Za-z]{1,6}|[0-9]{1,4}|[^\s\w]/g;
    let m;
    while ((m = regex.exec(text)) !== null) {
        matches.push({ token: m[0], start: m.index, end: m.index + m[0].length });
    }
    return matches;
}

export function countTokensApprox(text) {
    if (!text || !text.trim()) return 0;
    return tokenizeSubwordApprox(text).length;
}

export function chunkPagesTokenAware(pages, chunkSize = 220, chunkOverlap = 32) {
    const size = Math.max(64, Math.min(512, Number(chunkSize) || 220));
    const overlap = Math.max(0, Math.min(size - 16, Number(chunkOverlap) || 32));
    const step = size - overlap;
    const chunks = [];
    let chunkIndex = 0;

    for (const [pageIdx, rawPage] of pages.entries()) {
        const clean = (rawPage || '').trim();
        if (!clean) continue;
        const tokens = tokenizeSubwordApprox(clean);
        if (!tokens.length) continue;

        for (let pos = 0; pos < tokens.length; pos += step) {
            const sliceTokens = tokens.slice(pos, pos + size);
            let charStart = sliceTokens[0].start;
            let charEnd = sliceTokens[sliceTokens.length - 1].end;
            let snippet = clean.slice(charStart, charEnd).trim();

            if (pos + size < tokens.length) {
                const sentenceMatch = snippet.match(/^([\s\S]{60,}[.!?])\s+[^.!?]*$/);
                if (sentenceMatch && sentenceMatch[1].length >= snippet.length * 0.65) {
                    snippet = sentenceMatch[1].trim();
                    charEnd = charStart + snippet.length;
                }
            }

            if (snippet) {
                const injectionSignals = detectPromptInjection(snippet);
                const safeText = sanitizePassageText(snippet);
                chunks.push({
                    chunkIndex,
                    pageNumber: pageIdx + 1,
                    charStart,
                    charEnd,
                    tokenCount: countTokensApprox(safeText),
                    content: safeText,
                    injectionFlagged: injectionSignals.length > 0,
                    injectionSignals,
                });
                chunkIndex += 1;
            }
            if (pos + size >= tokens.length) break;
        }
    }
    return chunks;
}

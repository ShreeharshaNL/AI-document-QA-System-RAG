import { getDocument, GlobalWorkerOptions } from './pdfjs/pdf.min.mjs';

GlobalWorkerOptions.workerSrc = new URL('./pdfjs/pdf.worker.min.mjs', import.meta.url).href;

export async function readPdf(file) {
    if (file.size > 10 * 1024 * 1024) throw new Error('Choose a PDF smaller than 10 MB.');
    const pdf = await getDocument({
        data: await file.arrayBuffer(), isEvalSupported: false,
        cMapUrl: '/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: '/pdfjs/standard_fonts/'
    }).promise;
    try {
        if (pdf.numPages > 40) throw new Error('Choose up to 40 pages at a time.');
        const pages = [];
        for (let n = 1; n <= pdf.numPages; n++) {
            const page = await pdf.getPage(n);
            const content = await page.getTextContent();
            pages.push(content.items.map(item => item.str || '').join(' ').trim());
            page.cleanup();
        }
        if (!pages.some(Boolean)) throw new Error('This PDF has no selectable text. Run OCR on the scan, then upload it again.');
        return pages;
    } finally {
        await pdf.destroy();
    }
}

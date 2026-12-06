import hashlib
import io
import re
from typing import Dict, List

import tiktoken

from app.core.security import detect_prompt_injection, sanitize_passage_text

_ENCODER = tiktoken.get_encoding("cl100k_base")
_SENTENCE_BREAK = re.compile(r"(?<=[.!?])\s+")


def count_tokens(text: str) -> int:
    return len(_ENCODER.encode(text or ""))


def validate_pdf_bytes(pdf_bytes: bytes, max_bytes: int, max_pages: int) -> int:
    if not pdf_bytes or not pdf_bytes.lstrip().startswith(b"%PDF-"):
        raise ValueError("Invalid PDF file: missing %PDF- header")
    if len(pdf_bytes) > max_bytes:
        raise ValueError(f"PDF exceeds maximum size limit of {max_bytes // (1024 * 1024)} MB")
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(pdf_bytes))
    num_pages = len(reader.pages)
    if num_pages == 0:
        raise ValueError("PDF contains zero pages")
    if num_pages > max_pages:
        raise ValueError(f"PDF exceeds maximum page limit of {max_pages} pages")
    return num_pages


class DocumentChunker:
    """Token-aware sliding-window chunker preserving exact page numbers and char spans."""

    def __init__(self, chunk_size: int = 256, chunk_overlap: int = 32):
        if chunk_size <= 0:
            raise ValueError("chunk_size must be positive")
        if chunk_overlap < 0 or chunk_overlap >= chunk_size:
            raise ValueError("chunk_overlap must be >= 0 and < chunk_size")
        self.chunk_size = chunk_size
        self.chunk_overlap = chunk_overlap

    def chunk_text(self, text: str, page_number: int = 1, start_idx: int = 0) -> List[Dict]:
        raw = (text or "").strip()
        if not raw:
            return []

        token_ids = _ENCODER.encode(raw)
        if not token_ids:
            return []

        chunks: List[Dict] = []
        step = self.chunk_size - self.chunk_overlap
        chunk_idx = start_idx
        char_cursor = 0
        pos = 0

        while pos < len(token_ids):
            window_ids = token_ids[pos : pos + self.chunk_size]
            piece = _ENCODER.decode(window_ids).strip()
            if piece:
                # Try snapping non-final windows cleanly to a sentence boundary near the end
                if pos + self.chunk_size < len(token_ids):
                    breaks = [m.start() for m in _SENTENCE_BREAK.finditer(piece)]
                    tail_breaks = [b for b in breaks if b >= int(len(piece) * 0.65)]
                    if tail_breaks:
                        piece = piece[: tail_breaks[-1]].strip()

                found_at = raw.find(piece[: min(40, len(piece))], max(0, char_cursor - 120))
                char_start = found_at if found_at >= 0 else char_cursor
                char_end = min(len(raw), char_start + len(piece))
                char_cursor = char_end

                injection_flags = detect_prompt_injection(piece)
                safe_piece = sanitize_passage_text(piece)

                chunks.append({
                    "chunk_index": chunk_idx,
                    "page_number": page_number,
                    "char_start": char_start,
                    "char_end": char_end,
                    "token_count": count_tokens(safe_piece),
                    "content": safe_piece,
                    "injection_flagged": bool(injection_flags),
                    "injection_signals": injection_flags,
                })
                chunk_idx += 1

            if pos + self.chunk_size >= len(token_ids):
                break
            pos += step

        return chunks

    def extract_and_chunk_pdf(
        self, pdf_bytes: bytes, max_bytes: int = 10 * 1024 * 1024, max_pages: int = 40
    ) -> Dict:
        validate_pdf_bytes(pdf_bytes, max_bytes=max_bytes, max_pages=max_pages)
        from pypdf import PdfReader

        reader = PdfReader(io.BytesIO(pdf_bytes))
        chunks: List[Dict] = []
        pages_text: List[str] = []
        chunk_idx = 0

        for page_num, page in enumerate(reader.pages, start=1):
            text = page.extract_text() or ""
            pages_text.append(text)
            page_chunks = self.chunk_text(text, page_number=page_num, start_idx=chunk_idx)
            chunks.extend(page_chunks)
            chunk_idx += len(page_chunks)

        canonical = "\n".join(pages_text).strip()
        content_hash = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
        return {
            "page_count": len(reader.pages),
            "content_hash": content_hash,
            "chunks": chunks,
        }

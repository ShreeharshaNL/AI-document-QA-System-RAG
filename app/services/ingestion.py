import asyncio
import hashlib
import uuid
from typing import Dict, List, Optional

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.security import detect_prompt_injection
from app.db.session import AsyncSessionLocal
from app.models.rag import Collection, Document, DocumentChunk, IngestionJob
from app.services.embeddings import embed_texts
from app.services.pdf_parser import DocumentChunker


async def ensure_collection_access(
    session: AsyncSession,
    user_id: str,
    collection_id: Optional[str],
    visibility: str = "private",
) -> Collection:
    if collection_id:
        col = (await session.execute(select(Collection).where(Collection.id == collection_id))).scalar_one_or_none()
        if not col:
            raise ValueError(f"Collection not found: {collection_id}")
        if col.user_id != user_id and col.visibility != "public_demo":
            raise PermissionError("You do not own this collection")
        return col

    col_id = f"col-user-{user_id}" if visibility == "private" else "col-public-demo"
    col = (await session.execute(select(Collection).where(Collection.id == col_id))).scalar_one_or_none()
    if not col:
        col = Collection(
            id=col_id,
            user_id=user_id,
            name="Private Workspace" if visibility == "private" else "Shared Public Library",
            visibility=visibility,
        )
        session.add(col)
        await session.flush()
    return col


async def run_ingestion_pipeline(
    session: AsyncSession,
    user_id: str,
    collection_id: str,
    visibility: str,
    title: str,
    filename: str,
    classification: str,
    raw_bytes: Optional[bytes] = None,
    pages_text: Optional[List[str]] = None,
    is_pdf: bool = False,
    chunk_size: int = settings.CHUNK_SIZE_TOKENS,
    chunk_overlap: int = settings.CHUNK_OVERLAP_TOKENS,
    job_id: Optional[str] = None,
) -> Dict:
    chunker = DocumentChunker(chunk_size=chunk_size, chunk_overlap=chunk_overlap)

    if job_id:
        job = (await session.execute(select(IngestionJob).where(IngestionJob.id == job_id))).scalar_one_or_none()
    else:
        job = None

    if job:
        job.status = "CHUNKING"
        job.progress_pct = 20
        job.attempts += 1
        await session.commit()

    if is_pdf and raw_bytes is not None:
        parsed = chunker.extract_and_chunk_pdf(
            raw_bytes,
            max_bytes=settings.MAX_UPLOAD_BYTES,
            max_pages=settings.MAX_PDF_PAGES,
        )
        chunks = parsed["chunks"]
        content_hash = parsed["content_hash"]
        page_count = parsed["page_count"]
        file_size = len(raw_bytes)
    else:
        page_list = pages_text or []
        if len(page_list) > settings.MAX_PDF_PAGES:
            raise ValueError(f"Document exceeds {settings.MAX_PDF_PAGES} pages limit")
        chunks = []
        idx = 0
        for p_no, page in enumerate(page_list, start=1):
            p_chunks = chunker.chunk_text(page, page_number=p_no, start_idx=idx)
            chunks.extend(p_chunks)
            idx += len(p_chunks)
        canonical = "\n".join(page_list).strip()
        content_hash = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
        page_count = max(1, len(page_list))
        file_size = len(canonical.encode("utf-8"))

    if not chunks:
        raise ValueError("No selectable text found in document")
    if len(chunks) > settings.MAX_CHUNKS_PER_DOC:
        raise ValueError(f"Document exceeds maximum {settings.MAX_CHUNKS_PER_DOC} chunks limit")

    dup_stmt = select(Document).where(Document.user_id == user_id, Document.content_hash == content_hash)
    existing = (await session.execute(dup_stmt)).scalar_one_or_none()
    if existing:
        raise FileExistsError(f"Duplicate document already indexed as {existing.id}")

    if job:
        job.status = "EMBEDDING"
        job.progress_pct = 55
        job.total_chunks = len(chunks)
        await session.commit()

    vectors = embed_texts([c["content"] for c in chunks])
    any_injection = any(c["injection_flagged"] for c in chunks) or bool(detect_prompt_injection(title))

    doc_id = f"doc-{uuid.uuid4()}"
    doc = Document(
        id=doc_id,
        user_id=user_id,
        collection_id=collection_id,
        title=title.strip(),
        filename=filename,
        content_hash=content_hash,
        file_size=file_size,
        page_count=page_count,
        chunk_count=len(chunks),
        classification=classification,
        visibility=visibility,
        injection_flagged=any_injection,
    )
    session.add(doc)
    await session.flush()

    if job:
        job.status = "INDEXING"
        job.progress_pct = 85
        job.document_id = doc_id
        await session.commit()

    for c, vec in zip(chunks, vectors):
        session.add(
            DocumentChunk(
                id=f"chk-{uuid.uuid4().hex[:12]}",
                document_id=doc_id,
                user_id=user_id,
                collection_id=collection_id,
                visibility=visibility,
                chunk_index=c["chunk_index"],
                page_number=c["page_number"],
                char_start=c["char_start"],
                char_end=c["char_end"],
                token_count=c["token_count"],
                content=c["content"],
                embedding=vec,
                injection_flagged=c["injection_flagged"],
            )
        )
    await session.flush()
    await session.execute(
        text("UPDATE document_chunks SET tsv = to_tsvector('english', content) WHERE document_id = :doc_id"),
        {"doc_id": doc_id},
    )

    if job:
        job.status = "COMPLETED"
        job.progress_pct = 100
        job.processed_chunks = len(chunks)
        job.error_message = None

    await session.commit()

    return {
        "document_id": doc_id,
        "collection_id": collection_id,
        "title": doc.title,
        "filename": filename,
        "file_size": file_size,
        "page_count": page_count,
        "chunks_extracted": len(chunks),
        "content_hash": content_hash,
        "injection_flagged": any_injection,
        "status": "PROCESSED",
    }


async def process_ingestion_job_background(
    job_id: str,
    user_id: str,
    collection_id: str,
    visibility: str,
    title: str,
    filename: str,
    classification: str,
    raw_bytes: Optional[bytes],
    pages_text: Optional[List[str]],
    is_pdf: bool,
    chunk_size: int,
    chunk_overlap: int,
) -> None:
    """Async background ingestion worker with bounded exponential-backoff retries."""
    max_attempts = 3
    for attempt in range(1, max_attempts + 1):
        try:
            async with AsyncSessionLocal() as session:
                await run_ingestion_pipeline(
                    session=session,
                    user_id=user_id,
                    collection_id=collection_id,
                    visibility=visibility,
                    title=title,
                    filename=filename,
                    classification=classification,
                    raw_bytes=raw_bytes,
                    pages_text=pages_text,
                    is_pdf=is_pdf,
                    chunk_size=chunk_size,
                    chunk_overlap=chunk_overlap,
                    job_id=job_id,
                )
            return
        except (ValueError, FileExistsError, PermissionError) as non_retryable:
            async with AsyncSessionLocal() as session:
                job = (await session.execute(select(IngestionJob).where(IngestionJob.id == job_id))).scalar_one_or_none()
                if job:
                    job.status = "FAILED"
                    job.progress_pct = 100
                    job.error_message = str(non_retryable)
                    await session.commit()
            return
        except Exception as exc:
            if attempt >= max_attempts:
                async with AsyncSessionLocal() as session:
                    job = (await session.execute(select(IngestionJob).where(IngestionJob.id == job_id))).scalar_one_or_none()
                    if job:
                        job.status = "FAILED"
                        job.error_message = f"Failed after {max_attempts} attempts: {type(exc).__name__}"
                        await session.commit()
                return
            await asyncio.sleep(0.25 * (2 ** (attempt - 1)))

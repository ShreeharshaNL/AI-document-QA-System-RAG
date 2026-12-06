import asyncio
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile, status
from fastapi.responses import JSONResponse
from sqlalchemy import delete, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.security import get_current_user, get_optional_user
from app.db.session import get_db
from app.models.rag import Document, DocumentChunk, IngestionJob
from app.services.ingestion import (
    ensure_collection_access,
    process_ingestion_job_background,
    run_ingestion_pipeline,
)

router = APIRouter()


@router.post("/upload")
async def upload_document(
    file: Optional[UploadFile] = File(None),
    title: Optional[str] = Form(None),
    content: Optional[str] = Form(None),
    collection_id: Optional[str] = Form(None),
    classification: str = Form("ENGINEERING_SPEC"),
    chunk_size: int = Form(settings.CHUNK_SIZE_TOKENS),
    chunk_overlap: int = Form(settings.CHUNK_OVERLAP_TOKENS),
    async_mode: bool = Query(False),
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    user_id = current_user["sub"]
    if chunk_size < 64 or chunk_size > 512 or chunk_overlap < 0 or chunk_overlap >= chunk_size:
        raise HTTPException(status_code=400, detail="Invalid chunk_size (64..512) or chunk_overlap")

    raw_bytes: Optional[bytes] = None
    pages_text = None
    is_pdf = False
    filename = "document.txt"

    if file is not None:
        raw_bytes = await file.read()
        if not raw_bytes:
            raise HTTPException(status_code=400, detail="Uploaded file is empty")
        if len(raw_bytes) > settings.MAX_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="Uploaded file exceeds 10 MB limit")
        filename = file.filename or "document.pdf"
        is_pdf = filename.lower().endswith(".pdf") or (file.content_type == "application/pdf")
        if not is_pdf:
            pages_text = [raw_bytes.decode("utf-8", errors="ignore")]
    elif content and content.strip():
        pages_text = [content.strip()]
        filename = f"{(title or 'pasted-note').strip()}.txt"
    else:
        raise HTTPException(status_code=400, detail="Provide either a PDF/text file or pasted text content")

    doc_title = (title or filename.rsplit(".", 1)[0]).strip()
    if not doc_title:
        raise HTTPException(status_code=400, detail="Document title is required")

    try:
        col = await ensure_collection_access(db, user_id=user_id, collection_id=collection_id, visibility="private")
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc

    # Private uploads always remain private to the uploading user
    visibility = "private"

    if async_mode:
        job_id = f"job-{uuid.uuid4().hex[:12]}"
        job = IngestionJob(
            id=job_id,
            user_id=user_id,
            filename=filename,
            status="QUEUED",
            progress_pct=5,
        )
        db.add(job)
        await db.commit()
        asyncio.create_task(
            process_ingestion_job_background(
                job_id=job_id,
                user_id=user_id,
                collection_id=col.id,
                visibility=visibility,
                title=doc_title,
                filename=filename,
                classification=classification,
                raw_bytes=raw_bytes,
                pages_text=pages_text,
                is_pdf=is_pdf,
                chunk_size=chunk_size,
                chunk_overlap=chunk_overlap,
            )
        )
        return JSONResponse(
            status_code=status.HTTP_202_ACCEPTED,
            content={"job_id": job_id, "status": "QUEUED", "progress_pct": 5},
        )

    try:
        result = await run_ingestion_pipeline(
            session=db,
            user_id=user_id,
            collection_id=col.id,
            visibility=visibility,
            title=doc_title,
            filename=filename,
            classification=classification,
            raw_bytes=raw_bytes,
            pages_text=pages_text,
            is_pdf=is_pdf,
            chunk_size=chunk_size,
            chunk_overlap=chunk_overlap,
        )
        return result
    except FileExistsError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/ingestion/{job_id}")
async def get_ingestion_job(
    job_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    job = (
        await db.execute(
            select(IngestionJob).where(IngestionJob.id == job_id, IngestionJob.user_id == current_user["sub"])
        )
    ).scalar_one_or_none()
    if not job:
        raise HTTPException(status_code=404, detail="Ingestion job not found")
    return {
        "job_id": job.id,
        "document_id": job.document_id,
        "filename": job.filename,
        "status": job.status,
        "progress_pct": job.progress_pct,
        "total_chunks": job.total_chunks,
        "processed_chunks": job.processed_chunks,
        "attempts": job.attempts,
        "error_message": job.error_message,
    }


@router.get("/")
async def list_documents(
    collection_id: Optional[str] = Query(None),
    limit: int = Query(20, ge=1, le=100),
    offset: int = Query(0, ge=0),
    current_user: dict | None = Depends(get_optional_user),
    db: AsyncSession = Depends(get_db),
):
    if current_user:
        vis_filter = or_(Document.visibility == "public_demo", Document.user_id == current_user["sub"])
    else:
        vis_filter = Document.visibility == "public_demo"

    stmt = select(Document).where(vis_filter)
    if collection_id:
        stmt = stmt.where(Document.collection_id == collection_id)

    rows = list(
        (await db.execute(stmt.order_by(Document.created_at.asc()).limit(limit + 1).offset(offset)))
        .scalars()
        .all()
    )
    has_more = len(rows) > limit
    page_rows = rows[:limit]
    return {
        "documents": [
            {
                "id": d.id,
                "user_id": d.user_id,
                "collection_id": d.collection_id,
                "title": d.title,
                "filename": d.filename,
                "file_size": d.file_size,
                "page_count": d.page_count,
                "chunk_count": d.chunk_count,
                "classification": d.classification,
                "visibility": d.visibility,
                "injection_flagged": d.injection_flagged,
                "created_at": d.created_at.isoformat() if d.created_at else None,
            }
            for d in page_rows
        ],
        "next_offset": offset + limit if has_more else None,
    }


@router.get("/{doc_id}/passages")
async def get_document_passages(
    doc_id: str,
    offset: int = Query(0, ge=0),
    limit: int = Query(8, ge=1, le=50),
    current_user: dict | None = Depends(get_optional_user),
    db: AsyncSession = Depends(get_db),
):
    doc = (await db.execute(select(Document).where(Document.id == doc_id))).scalar_one_or_none()
    if not doc:
        raise HTTPException(status_code=404, detail="Record not found")
    if doc.visibility != "public_demo":
        if not current_user or doc.user_id != current_user["sub"]:
            raise HTTPException(status_code=404, detail="Record not found")

    stmt = (
        select(DocumentChunk)
        .where(DocumentChunk.document_id == doc_id)
        .order_by(DocumentChunk.chunk_index.asc())
        .limit(limit + 1)
        .offset(offset)
    )
    rows = list((await db.execute(stmt)).scalars().all())
    return {
        "entries": [
            {
                "page_number": c.page_number,
                "chunk_index": c.chunk_index,
                "token_count": c.token_count,
                "content": c.content,
            }
            for c in rows[:limit]
        ],
        "nextOffset": offset + limit if len(rows) > limit else None,
    }


@router.delete("/{doc_id}")
async def delete_document(
    doc_id: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    doc = (await db.execute(select(Document).where(Document.id == doc_id))).scalar_one_or_none()
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found")
    if doc.user_id != current_user["sub"]:
        raise HTTPException(status_code=403, detail="Only the document owner can delete this document")
    await db.execute(delete(Document).where(Document.id == doc_id))
    await db.commit()
    return {"deleted": True, "document_id": doc_id}

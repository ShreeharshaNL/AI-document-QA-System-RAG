import json
import time
import uuid
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.security import get_current_user, get_optional_user
from app.db.session import get_db
from app.models.rag import ConversationTurn
from app.services.retrieval import (
    generate_answer,
    hybrid_retrieve,
    rewrite_follow_up_query,
    stream_answer_tokens,
)

router = APIRouter()


class QuestionRequest(BaseModel):
    question: str = Field(..., min_length=1, max_length=2000)
    document_id: Optional[str] = None
    collection_id: Optional[str] = None
    conversation_id: Optional[str] = None
    top_k: int = Field(default=settings.DEFAULT_TOP_K, ge=1, le=settings.MAX_TOP_K)
    min_score: float = Field(default=settings.MIN_RELEVANCE_SCORE, ge=0.0, le=1.0)
    use_reranker: bool = True
    search_mode: str = Field(default="hybrid", pattern="^(hybrid|semantic|bm25)$")
    stream: bool = False


class Citation(BaseModel):
    document_id: str
    document_title: str
    chunk_index: int
    page_number: int
    char_start: int
    char_end: int
    content: str
    semantic_score: float
    bm25_score: float
    rrf_score: float
    rerank_score: float


class AnswerResponse(BaseModel):
    qa_id: str
    conversation_id: str
    question: str
    rewritten_query: str
    answer: str
    abstained: bool
    abstention_reason: Optional[str] = None
    generation_mode: str
    citations: List[Citation]
    latency_ms: int


@router.post("/ask")
async def ask_question(
    request: QuestionRequest,
    current_user: dict | None = Depends(get_optional_user),
    db: AsyncSession = Depends(get_db),
):
    q = request.question.strip()
    if not q:
        raise HTTPException(status_code=400, detail="Question cannot be empty")

    user_id = current_user["sub"] if current_user else None
    conv_id = request.conversation_id or f"conv-{uuid.uuid4().hex[:10]}"
    start = time.perf_counter()

    rewritten = (
        await rewrite_follow_up_query(db, conv_id, user_id, q)
        if (user_id and request.conversation_id)
        else q
    )

    try:
        passages, abstained, reason = await hybrid_retrieve(
            session=db,
            user_id=user_id,
            query=rewritten,
            document_id=request.document_id,
            collection_id=request.collection_id,
            top_k=request.top_k,
            min_score=request.min_score,
            use_reranker=request.use_reranker,
            search_mode=request.search_mode,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc

    citations_payload = [
        {
            "document_id": c["document_id"],
            "document_title": c["document_title"],
            "chunk_index": c["chunk_index"],
            "page_number": c["page_number"],
            "char_start": c["char_start"],
            "char_end": c["char_end"],
            "content": c["content"],
            "semantic_score": c["semantic_score"],
            "bm25_score": c["bm25_score"],
            "rrf_score": c["rrf_score"],
            "rerank_score": c["rerank_score"],
        }
        for c in (passages if not abstained else passages[:2])
    ]
    qa_id = f"qa-{uuid.uuid4().hex[:10]}"

    if request.stream:
        async def event_stream():
            meta = {
                "qa_id": qa_id,
                "conversation_id": conv_id,
                "rewritten_query": rewritten,
                "abstained": abstained,
                "abstention_reason": reason,
                "citations": citations_payload,
            }
            yield f"event: metadata\ndata: {json.dumps(meta)}\n\n"
            chunks_out = []
            mode_used = "extractive_grounded"
            async for delta, mode_used in stream_answer_tokens(q, passages, abstained):
                chunks_out.append(delta)
                yield f"event: token\ndata: {json.dumps({'delta': delta})}\n\n"
            full_answer = "".join(chunks_out)
            elapsed_ms = int((time.perf_counter() - start) * 1000)
            if user_id:
                db.add(
                    ConversationTurn(
                        id=qa_id,
                        conversation_id=conv_id,
                        user_id=user_id,
                        document_id=request.document_id,
                        collection_id=request.collection_id,
                        question=q,
                        rewritten_query=rewritten,
                        answer=full_answer,
                        abstained=abstained,
                        citations_json=json.dumps(citations_payload),
                        top_score=citations_payload[0]["rerank_score"] if citations_payload else 0.0,
                        latency_ms=elapsed_ms,
                    )
                )
                await db.commit()
            yield f"event: done\ndata: {json.dumps({'qa_id': qa_id, 'generation_mode': mode_used, 'latency_ms': elapsed_ms})}\n\n"

        return StreamingResponse(event_stream(), media_type="text/event-stream")

    try:
        answer, mode = await generate_answer(q, passages, abstained)
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Answer synthesis failed: {type(exc).__name__}") from exc

    elapsed_ms = int((time.perf_counter() - start) * 1000)
    if user_id:
        db.add(
            ConversationTurn(
                id=qa_id,
                conversation_id=conv_id,
                user_id=user_id,
                document_id=request.document_id,
                collection_id=request.collection_id,
                question=q,
                rewritten_query=rewritten,
                answer=answer,
                abstained=abstained,
                citations_json=json.dumps(citations_payload),
                top_score=citations_payload[0]["rerank_score"] if citations_payload else 0.0,
                latency_ms=elapsed_ms,
            )
        )
        await db.commit()

    return AnswerResponse(
        qa_id=qa_id,
        conversation_id=conv_id,
        question=q,
        rewritten_query=rewritten,
        answer=answer,
        abstained=abstained,
        abstention_reason=reason,
        generation_mode=mode,
        citations=[Citation(**c) for c in citations_payload],
        latency_ms=elapsed_ms,
    )


@router.get("/history")
async def get_history(
    limit: int = Query(15, ge=1, le=50),
    offset: int = Query(0, ge=0),
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    stmt = (
        select(ConversationTurn)
        .where(ConversationTurn.user_id == current_user["sub"])
        .order_by(ConversationTurn.created_at.desc())
        .limit(limit + 1)
        .offset(offset)
    )
    rows = list((await db.execute(stmt)).scalars().all())
    has_more = len(rows) > limit
    return {
        "history": [
            {
                "id": r.id,
                "conversation_id": r.conversation_id,
                "document_id": r.document_id,
                "question": r.question,
                "answer": r.answer,
                "abstained": r.abstained,
                "top_score": r.top_score,
                "latency_ms": r.latency_ms,
                "created_at": r.created_at.isoformat() if r.created_at else None,
            }
            for r in rows[:limit]
        ],
        "next_offset": offset + limit if has_more else None,
    }

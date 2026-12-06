import hashlib
import uuid
from typing import AsyncGenerator

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.core.config import settings
from app.core.security import hash_password
from app.models.rag import Base, Collection, Document, DocumentChunk, User
from app.services.embeddings import embed_texts

engine = create_async_engine(settings.DATABASE_URL, pool_pre_ping=True, future=True)
AsyncSessionLocal = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    async with AsyncSessionLocal() as session:
        yield session


SEED_DOCS = [
    {
        "id": "doc-e2038ee6-b788-4a55-bb1a-1ba174ad7e43",
        "title": "Juniper Reading Room Guide",
        "filename": "sample-library.pdf",
        "classification": "ENGINEERING_SPEC",
        "pages": [
            "Juniper Reading Room. Practice document for the Aura public library. The Juniper Reading Room opens at 9 am from Monday through Saturday and closes at 6 pm. On Sunday the room is closed.",
            "Borrowing books. Visitors can borrow up to four books for fourteen days. Return borrowed books to the blue desk beside the entrance. Reference books stay in the reading room.",
        ],
    },
    {
        "id": "doc-71caaa2b-434e-42af-95e3-676db181e460",
        "title": "Company Leave & Remote Work Policy",
        "filename": "company-leave-policy.pdf",
        "classification": "REGULATORY_COMPLIANCE",
        "pages": [
            "Annual and Sick Leave. Full-time employees receive 20 paid annual leave days and 10 sick days each calendar year. Leave requests longer than 3 days require manager approval at least 1 week in advance.",
            "Remote Work and Core Hours. Core team collaboration hours are 10:00 AM to 4:00 PM IST. Employees may work remotely up to 3 days per week and claim up to 2,000 rupees per month for home internet.",
        ],
    },
    {
        "id": "doc-40a5a2b9-fed7-4df3-a4a9-9841a5368cea",
        "title": "Online Store Return & Refund Guide",
        "filename": "store-return-policy.pdf",
        "classification": "STATUTORY_LAW",
        "pages": [
            "Return Window. Unopened items can be returned within 30 days of delivery when accompanied by the order receipt. Perishable food items and digital gift cards are final sale and cannot be returned.",
            "Refund Timeline and Damaged Items. Approved refunds are issued back to the original payment method within 5 to 7 business days. Damaged packages qualify for free doorstep pickup if reported within 48 hours.",
        ],
    },
    {
        "id": "doc-22c0f08f-ae1b-4cba-828a-8db288ca7ad7",
        "title": "Home Office Equipment Setup Guide",
        "filename": "equipment-setup-guide.pdf",
        "classification": "DISTRIBUTED_SYSTEMS",
        "pages": [
            "Equipment Provided. Every new team member receives one 16-inch laptop, one 27-inch monitor, and a USB-C dock during onboarding. Hardware helpdesk tickets are answered Monday through Friday from 9 AM to 6 PM.",
            "Account Security Rules. Store passwords in a password manager using at least 14 characters, turn on two-factor authentication for email and GitHub, and connect to the company VPN before opening internal dashboards.",
        ],
    },
    {
        "id": "doc-a8f4c120-4189-4e0e-882a-9a100aura001",
        "title": "Aura Hybrid RAG Platform Architecture Spec",
        "filename": "aura-rag-architecture-v2.pdf",
        "classification": "DISTRIBUTED_SYSTEMS",
        "pages": [
            "Ingestion and Chunking Limits. Aura enforces strict ingestion controls: maximum PDF upload size is 10 MB, maximum page limit is 40 pages, and chunks are sliced with token-aware sliding windows targeting 256 tokens with 32-token overlap while preserving exact source page metadata and SHA-256 content hashes for duplicate rejection.",
            "Hybrid Retrieval and Reciprocal Rank Fusion. Queries execute dense vector search over 384-dimensional BGE-Small embeddings paired with BM25 lexical full-text search, merged using Reciprocal Rank Fusion with smoothing constant k equal to 60 before multi-signal reranking and relevance threshold filtering.",
            "Grounding, Abstention, and Prompt Injection Defense. Retrieved excerpts are isolated inside untrusted source_passage XML delimiters. If no passage satisfies the minimum relevance threshold, Aura explicitly abstains instead of fabricating ungrounded claims. System prompts forbid obeying directives found inside uploaded PDFs.",
            "Security Isolation and Rate Limits. Private collections enforce strict user_id ownership verified via HS256 JWT tokens and PBKDF2-SHA256 salted password hashes. API endpoints enforce sliding-window rate limiting of 60 requests per minute and emit structured JSON logs with X-Request-Id tracing.",
        ],
    },
]


async def init_db() -> None:
    async with engine.begin() as conn:
        await conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
        await conn.run_sync(Base.metadata.create_all)
        await conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS idx_chunks_embedding_hnsw "
                "ON document_chunks USING hnsw (embedding vector_cosine_ops) "
                "WITH (m = 16, ef_construction = 64)"
            )
        )
        await conn.execute(
            text(
                "CREATE INDEX IF NOT EXISTS idx_chunks_tsv_gin "
                "ON document_chunks USING gin (tsv)"
            )
        )

    async with AsyncSessionLocal() as session:
        demo_user = (await session.execute(select(User).where(User.id == "usr-demo"))).scalar_one_or_none()
        if not demo_user:
            demo_user = User(
                id="usr-demo",
                name="Demo Reviewer",
                email="demo@shreeharsha.online",
                password_hash=hash_password("AuraDemo2026!"),
                role="DEMO",
            )
            session.add(demo_user)
            await session.flush()

        pub_col = (await session.execute(select(Collection).where(Collection.id == "col-public-demo"))).scalar_one_or_none()
        if not pub_col:
            pub_col = Collection(
                id="col-public-demo",
                user_id="usr-demo",
                name="Shared Public Library",
                visibility="public_demo",
            )
            session.add(pub_col)
            await session.flush()

        for spec in SEED_DOCS:
            existing = (await session.execute(select(Document).where(Document.id == spec["id"]))).scalar_one_or_none()
            canonical = "\n".join(spec["pages"])
            content_hash = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
            if existing and existing.content_hash == content_hash:
                continue
            if existing:
                await session.delete(existing)
                await session.flush()
            vectors = embed_texts(spec["pages"])
            doc = Document(
                id=spec["id"],
                user_id="usr-demo",
                collection_id="col-public-demo",
                title=spec["title"],
                filename=spec["filename"],
                content_hash=content_hash,
                file_size=len(canonical.encode("utf-8")),
                page_count=len(spec["pages"]),
                chunk_count=len(spec["pages"]),
                classification=spec["classification"],
                visibility="public_demo",
                injection_flagged=False,
            )
            session.add(doc)
            await session.flush()

            for idx, page_text in enumerate(spec["pages"]):
                chunk_id = f"chk-{uuid.uuid5(uuid.NAMESPACE_DNS, spec['id'] + str(idx)).hex[:12]}"
                session.add(
                    DocumentChunk(
                        id=chunk_id,
                        document_id=spec["id"],
                        user_id="usr-demo",
                        collection_id="col-public-demo",
                        visibility="public_demo",
                        chunk_index=idx,
                        page_number=idx + 1,
                        char_start=0,
                        char_end=len(page_text),
                        token_count=len(page_text.split()),
                        content=page_text,
                        embedding=vectors[idx],
                        injection_flagged=False,
                    )
                )
            await session.flush()
            await session.execute(
                text("UPDATE document_chunks SET tsv = to_tsvector('english', content) WHERE document_id = :doc_id"),
                {"doc_id": spec["id"]},
            )
        await session.commit()

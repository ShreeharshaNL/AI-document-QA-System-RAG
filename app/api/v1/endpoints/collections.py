import uuid
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import get_current_user, get_optional_user
from app.db.session import get_db
from app.models.rag import Collection

router = APIRouter()


class CreateCollectionRequest(BaseModel):
    name: str = Field(..., min_length=2, max_length=120)
    visibility: str = Field("private", pattern="^(private|public_demo)$")


@router.get("/")
async def list_collections(
    current_user: dict | None = Depends(get_optional_user),
    db: AsyncSession = Depends(get_db),
):
    if current_user:
        stmt = select(Collection).where(
            or_(Collection.visibility == "public_demo", Collection.user_id == current_user["sub"])
        )
    else:
        stmt = select(Collection).where(Collection.visibility == "public_demo")
    cols = list((await db.execute(stmt.order_by(Collection.created_at.asc()))).scalars().all())
    return {
        "collections": [
            {"id": c.id, "name": c.name, "visibility": c.visibility, "user_id": c.user_id}
            for c in cols
        ]
    }


@router.post("/", status_code=status.HTTP_201_CREATED)
async def create_collection(
    req: CreateCollectionRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    if req.visibility == "public_demo" and current_user.get("role") != "ADMIN":
        raise HTTPException(status_code=403, detail="Only admins can create public demo collections")

    col = Collection(
        id=f"col-{uuid.uuid4().hex[:12]}",
        user_id=current_user["sub"],
        name=req.name.strip(),
        visibility="private",
    )
    db.add(col)
    await db.commit()
    return {"collection": {"id": col.id, "name": col.name, "visibility": col.visibility, "user_id": col.user_id}}

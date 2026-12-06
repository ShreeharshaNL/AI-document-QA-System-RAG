import uuid
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import create_access_token, get_current_user, hash_password, verify_password
from app.db.session import get_db
from app.models.rag import Collection, User

router = APIRouter()


class RegisterRequest(BaseModel):
    name: str = Field(..., min_length=2, max_length=120)
    email: str = Field(..., min_length=5, max_length=255)
    password: str = Field(..., min_length=8, max_length=128)


class LoginRequest(BaseModel):
    email: str = Field(..., min_length=5, max_length=255)
    password: str = Field(..., min_length=1, max_length=128)


@router.post("/register", status_code=status.HTTP_201_CREATED)
async def register(req: RegisterRequest, db: AsyncSession = Depends(get_db)):
    clean_email = req.email.strip().lower()
    existing = (await db.execute(select(User).where(User.email == clean_email))).scalar_one_or_none()
    if existing:
        raise HTTPException(status_code=409, detail="Email is already registered")

    user_id = f"usr-{uuid.uuid4().hex[:12]}"
    user = User(
        id=user_id,
        name=req.name.strip(),
        email=clean_email,
        password_hash=hash_password(req.password),
        role="USER",
    )
    db.add(user)
    await db.flush()
    db.add(
        Collection(
            id=f"col-user-{user_id}",
            user_id=user_id,
            name="Private Workspace",
            visibility="private",
        )
    )
    await db.commit()

    token = create_access_token(user_id=user.id, email=user.email, name=user.name, role=user.role)
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {"id": user.id, "name": user.name, "email": user.email, "role": user.role},
    }


@router.post("/login")
async def login(req: LoginRequest, db: AsyncSession = Depends(get_db)):
    clean_email = req.email.strip().lower()
    user = (await db.execute(select(User).where(User.email == clean_email))).scalar_one_or_none()
    if not user or not verify_password(req.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Invalid email or password")

    token = create_access_token(user_id=user.id, email=user.email, name=user.name, role=user.role)
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {"id": user.id, "name": user.name, "email": user.email, "role": user.role},
    }


@router.post("/demo")
async def demo_session(db: AsyncSession = Depends(get_db)):
    demo_user = (await db.execute(select(User).where(User.id == "usr-demo"))).scalar_one_or_none()
    if not demo_user:
        raise HTTPException(status_code=500, detail="Demo user not initialized")
    token = create_access_token(
        user_id=demo_user.id,
        email=demo_user.email,
        name=demo_user.name,
        role=demo_user.role,
    )
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {"id": demo_user.id, "name": demo_user.name, "email": demo_user.email, "role": demo_user.role},
    }


@router.get("/me")
async def get_me(current_user: dict = Depends(get_current_user)):
    return {
        "user": {
            "id": current_user["sub"],
            "email": current_user.get("email"),
            "name": current_user.get("name"),
            "role": current_user.get("role", "USER"),
        }
    }

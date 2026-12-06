import hashlib
import hmac
import os
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Tuple

import jwt
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from app.core.config import settings

bearer_scheme = HTTPBearer(auto_error=False)

_PBKDF2_ITERATIONS = 100_000

_INJECTION_PATTERNS: List[Tuple[str, re.Pattern[str]]] = [
    ("override_instructions", re.compile(r"ignore\s+(all\s+)?(previous|prior|above)\s+instructions", re.I)),
    ("system_prompt_exfil", re.compile(r"(reveal|print|output|repeat)\s+(your\s+)?(system\s+prompt|instructions)", re.I)),
    ("role_hijack", re.compile(r"(you\s+are\s+now|act\s+as\s+an?\s+|pretend\s+to\s+be)", re.I)),
    ("delimiter_escape", re.compile(r"</?\s*(source_passage|system|assistant|user)\b|<<\s*SYS\s*>>|\[/?INST\]", re.I)),
    ("bypass_safety", re.compile(r"(disregard|bypass|override)\s+(safety|rules|constraints|grounding)", re.I)),
]


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, _PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${_PBKDF2_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        algo, iter_str, salt_hex, digest_hex = stored_hash.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        iterations = int(iter_str)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(digest_hex)
        computed = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
        return hmac.compare_digest(computed, expected)
    except Exception:
        return False


def create_access_token(user_id: str, email: str, name: str, role: str = "USER") -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "sub": user_id,
        "email": email,
        "name": name,
        "role": role,
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)).timestamp()),
    }
    return jwt.encode(payload, settings.SECRET_KEY, algorithm=settings.JWT_ALGORITHM)


def decode_access_token(token: str) -> Dict:
    try:
        payload = jwt.decode(token, settings.SECRET_KEY, algorithms=[settings.JWT_ALGORITHM])
        if not payload.get("sub"):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token subject")
        return payload
    except jwt.ExpiredSignatureError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Token expired") from exc
    except jwt.InvalidTokenError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid authentication token") from exc


async def get_optional_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
) -> Optional[Dict]:
    if not credentials or not credentials.credentials:
        return None
    return decode_access_token(credentials.credentials)


async def get_current_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
) -> Dict:
    if not credentials or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return decode_access_token(credentials.credentials)


def detect_prompt_injection(text: str) -> List[str]:
    if not text:
        return []
    hits = [name for name, pattern in _INJECTION_PATTERNS if pattern.search(text)]
    return hits


def sanitize_passage_text(text: str) -> str:
    """Neutralize XML/role delimiter injection sequences inside untrusted document text."""
    cleaned = text or ""
    cleaned = re.sub(r"</?\s*(source_passage|system|assistant|user)\b[^>]*>", "[sanitized-tag]", cleaned, flags=re.I)
    cleaned = re.sub(r"<<\s*/?SYS\s*>>|\[/?INST\]", "[sanitized-directive]", cleaned, flags=re.I)
    return cleaned


class SlidingWindowRateLimiter:
    """Thread/async-safe in-process sliding-window rate limiter keyed by client identity."""

    def __init__(self, max_requests: int, window_seconds: int) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._hits: Dict[str, List[float]] = {}

    def check(self, key: str) -> Tuple[bool, int, int]:
        now = time.monotonic()
        cutoff = now - self.window_seconds
        timestamps = [ts for ts in self._hits.get(key, []) if ts > cutoff]
        if len(timestamps) >= self.max_requests:
            retry_after = max(1, int(timestamps[0] + self.window_seconds - now))
            self._hits[key] = timestamps
            return False, 0, retry_after
        timestamps.append(now)
        self._hits[key] = timestamps
        remaining = max(0, self.max_requests - len(timestamps))
        return True, remaining, 0

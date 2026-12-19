"""Authentication, Argon2id hashing, signed JWTs, plan tokens, and BYOK envelope encryption."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from datetime import datetime, timedelta, timezone
from typing import Any

import jwt
from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
from cryptography.fernet import Fernet
from fastapi import Depends, HTTPException, Request
from sqlalchemy.orm import Session

from .config import get_settings
from .db import ApiClient, User, get_db

_hasher = PasswordHasher()


def hash_password(password: str) -> str:
    return _hasher.hash(password)


def verify_password(password: str, password_hash: str) -> bool:
    try:
        return _hasher.verify(password_hash, password)
    except VerifyMismatchError:
        return False
    except Exception:
        return False


def _fernet() -> Fernet:
    s = get_settings()
    raw = (s.kek_secret or s.secret_key).encode("utf-8")
    key = base64.urlsafe_b64encode(hashlib.sha256(raw).digest())
    return Fernet(key)


def encrypt_secret(plaintext: str) -> str:
    return _fernet().encrypt(plaintext.encode("utf-8")).decode("utf-8")


def decrypt_secret(ciphertext: str) -> str:
    return _fernet().decrypt(ciphertext.encode("utf-8")).decode("utf-8")


def create_access_token(user_id: str, email: str, scopes: list[str] | None = None) -> str:
    s = get_settings()
    now = datetime.now(timezone.utc)
    payload = {
        "sub": user_id,
        "email": email,
        "scopes": scopes or ["datasets:read", "datasets:write", "export"],
        "iss": s.oauth_issuer,
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=s.access_token_ttl_minutes)).timestamp()),
    }
    return jwt.encode(payload, s.secret_key, algorithm="HS256")


def decode_access_token(token: str) -> dict[str, Any]:
    s = get_settings()
    return jwt.decode(token, s.secret_key, algorithms=["HS256"], options={"verify_iss": False})


def sign_plan_token(plan_id: str, plan_hash: str, dataset_id: str, input_version_id: str) -> str:
    """Short-lived HMAC-SHA256 plan token identifying a previewed plan (TRD §11.3)."""
    s = get_settings()
    body = {
        "plan_id": plan_id,
        "plan_hash": plan_hash,
        "dataset_id": dataset_id,
        "input_version_id": input_version_id,
        "exp": int(time.time()) + s.plan_token_ttl_minutes * 60,
    }
    raw = base64.urlsafe_b64encode(json.dumps(body, sort_keys=True, separators=(",", ":")).encode("utf-8")).decode("ascii")
    sig = hmac.new(s.secret_key.encode("utf-8"), raw.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{raw}.{sig}"


def verify_plan_token(token: str) -> dict[str, Any]:
    s = get_settings()
    if "." not in token:
        raise ValueError("Malformed plan token.")
    raw, sig = token.split(".", 1)
    expected = hmac.new(s.secret_key.encode("utf-8"), raw.encode("ascii"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(sig, expected):
        raise ValueError("Invalid plan token signature.")
    body = json.loads(base64.urlsafe_b64decode(raw.encode("ascii")).decode("utf-8"))
    if int(body.get("exp", 0)) < int(time.time()):
        raise ValueError("Plan token has expired. Generate a new preview.")
    return body


def hash_api_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def get_current_user(request: Request, db: Session = Depends(get_db)) -> User:
    auth_header = request.headers.get("Authorization", "")
    if not auth_header.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing Bearer authorization token.")
    token = auth_header[7:].strip()
    if not token:
        raise HTTPException(status_code=401, detail="Empty authorization token.")

    # Check static MCP API client tokens (prefix: sp_mcp_)
    if token.startswith("sp_mcp_"):
        th = hash_api_token(token)
        client = db.query(ApiClient).filter(ApiClient.token_hash == th, ApiClient.revoked_at.is_(None)).first()
        if not client:
            raise HTTPException(status_code=401, detail="Invalid or revoked API token.")
        user = db.query(User).filter(User.id == client.user_id, User.status == "active").first()
        if not user:
            raise HTTPException(status_code=401, detail="Account inactive.")
        return user

    try:
        payload = decode_access_token(token)
        user_id = payload.get("sub")
        if not user_id:
            raise ValueError("Missing sub claim.")
    except Exception as exc:
        raise HTTPException(status_code=401, detail="Invalid or expired access token.") from exc

    user = db.query(User).filter(User.id == user_id, User.status == "active").first()
    if not user:
        raise HTTPException(status_code=401, detail="User not found or inactive.")
    return user

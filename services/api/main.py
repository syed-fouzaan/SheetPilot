"""SheetPilot FastAPI REST API (TRD §10, §11).

Thin HTTP adapter over services/processing and services/ai.
Enforces:
- Strict owner isolation (returns 404 for foreign dataset IDs)
- RFC 9457 problem details on errors
- Preview -> Approve -> Commit protocol bound by canonical SHA-256 plan_hash
- Immutable branching version graph (undo/redo/restore never delete data)
- Formula-injection-safe exports
"""

from __future__ import annotations

import hashlib
import secrets
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from services.ai import generate_plan, narrate_result
from services.processing import (
    analyze_dataset,
    build_html_report,
    build_profile_and_issues,
    compare_tables,
    compute_plan_hash,
    execute_plan_preview,
    execute_readonly_query,
    export_table,
    get_registry,
    ingest_bytes,
    inspect_bytes,
    join_tables,
    read_table_window,
)

from .auth import (
    create_access_token,
    decrypt_secret,
    encrypt_secret,
    get_current_user,
    hash_api_token,
    hash_password,
    sign_plan_token,
    verify_password,
)
from .config import get_settings
from .db import (
    ApiClient,
    Approval,
    AuditLog,
    Dataset,
    DatasetVersion,
    ExportRecord,
    IdempotencyKey,
    OperationRecord,
    Plan,
    UploadSession,
    User,
    Workflow,
    get_db,
    init_db,
    new_id,
    utcnow,
)
from .storage import get_blob_store


# ------------------------------------------------------------------
# Top-level Pydantic Request Models (required with future annotations)
# ------------------------------------------------------------------
class RegisterReq(BaseModel):
    email: str = Field(..., min_length=4, max_length=255)
    password: str = Field(..., min_length=8, max_length=256)
    display_name: str = Field(default="User", min_length=1, max_length=120)


class LoginReq(BaseModel):
    email: str
    password: str


class GeminiKeyReq(BaseModel):
    api_key: str = Field(..., min_length=10, max_length=256)


class ApiClientReq(BaseModel):
    client_name: str = Field(..., min_length=1, max_length=120)
    scopes: list[str] = Field(default_factory=lambda: ["datasets:read"])


class InitUploadReq(BaseModel):
    filename: str = Field(..., min_length=1, max_length=255)


class InspectUploadReq(BaseModel):
    encoding: str | None = None
    delimiter: str | None = None
    sheet_name: str | None = None


class CreateDatasetReq(BaseModel):
    upload_id: str
    name: str | None = None
    encoding: str | None = None
    delimiter: str | None = None
    sheet_name: str | None = None
    type_overrides: dict[str, str] | None = None


class QueryReq(BaseModel):
    sql: str = Field(..., min_length=6, max_length=4000)
    row_limit: int = Field(default=500, ge=1, le=1000)
    version_id: str | None = None


class CreatePlanReq(BaseModel):
    operations: list[dict[str, Any]] = Field(..., min_length=1)


class ApprovePlanReq(BaseModel):
    channel: str = Field(default="ui")


class RestoreReq(BaseModel):
    version_id: str


class CompareReq(BaseModel):
    left_dataset_id: str
    right_dataset_id: str
    left_version_id: str | None = None
    right_version_id: str | None = None
    key_columns: list[str] = Field(..., min_length=1)


class JoinReq(BaseModel):
    left_dataset_id: str
    right_dataset_id: str
    left_key: str
    right_key: str
    join_type: str = "left"
    output_name: str = "Joined Dataset"


class ExportReq(BaseModel):
    format: str = "csv"  # csv | xlsx | json | html_report
    version_id: str | None = None
    columns: list[str] | None = None
    sanitize_formulas: bool = True
    utf8_bom: bool = False


class CreateWorkflowReq(BaseModel):
    name: str = Field(..., min_length=1, max_length=200)
    description: str = ""
    operations: list[dict[str, Any]] = Field(..., min_length=1)
    required_columns: list[str] = Field(default_factory=list)


class ReplayWorkflowReq(BaseModel):
    dataset_id: str


class AIPlanReq(BaseModel):
    dataset_id: str | None = None
    instruction: str = Field(..., min_length=3, max_length=2000)
    payload_level: int = Field(default=1, ge=0, le=3)
    schema_override: list[dict[str, Any]] | None = None
    profile_override: dict[str, Any] | None = None
    sample_rows: list[dict[str, Any]] | None = None
    masked_columns: list[str] | None = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    yield


def _problem(status: int, code: str, title: str, detail: str, errors: list[dict[str, Any]] | None = None) -> JSONResponse:
    return JSONResponse(
        status_code=status,
        media_type="application/problem+json",
        content={
            "type": f"https://sheetpilot.dev/errors/{code}",
            "title": title,
            "status": status,
            "detail": detail,
            "errors": errors or [],
            "request_id": str(uuid.uuid4())[:12],
        },
    )


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title="SheetPilot API",
        version="1.0.0",
        description="Deterministic, local-first-compatible data cleaning, profiling, and analysis API with optional Gemini AI planning.",
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins if settings.cors_origins != ["*"] else ["*"],
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allow_headers=["*"],
    )

    @app.middleware("http")
    async def security_headers(request: Request, call_next):  # noqa: ANN001
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        return response

    @app.exception_handler(HTTPException)
    async def http_exc_handler(_request: Request, exc: HTTPException):
        code_map = {
            401: "unauthorized",
            403: "forbidden",
            404: "not_found",
            409: "conflict",
            413: "limit_exceeded",
            415: "unsupported_format",
            422: "invalid_parameter",
        }
        return _problem(
            status=exc.status_code,
            code=code_map.get(exc.status_code, "http_error"),
            title=code_map.get(exc.status_code, "Request error").replace("_", " ").title(),
            detail=str(exc.detail),
        )

    @app.exception_handler(ValueError)
    async def value_err_handler(_request: Request, exc: ValueError):
        return _problem(422, "invalid_parameter", "Invalid parameter", str(exc))

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------
    def _audit(db: Session, actor_type: str, actor_id: str, action: str, res_type: str, res_id: str, result: str = "ok") -> None:
        db.add(
            AuditLog(
                actor_type=actor_type,
                actor_id=actor_id,
                action=action,
                resource_type=res_type,
                resource_id=res_id,
                result=result,
            )
        )

    def _get_owned_dataset(db: Session, user: User, dataset_id: str) -> Dataset:
        # Never reveal existence of another user's dataset (404 per TRD §10)
        ds = db.query(Dataset).filter(Dataset.id == dataset_id, Dataset.owner_id == user.id).first()
        if not ds:
            raise HTTPException(status_code=404, detail="Dataset not found.")
        return ds

    def _get_version(db: Session, ds: Dataset, version_id: str | None = None) -> DatasetVersion:
        vid = version_id or ds.head_version_id
        ver = db.query(DatasetVersion).filter(DatasetVersion.id == vid, DatasetVersion.dataset_id == ds.id).first()
        if not ver:
            raise HTTPException(status_code=404, detail="Dataset version not found.")
        return ver

    def _dataset_summary(db: Session, ds: Dataset) -> dict[str, Any]:
        ver = db.query(DatasetVersion).filter(DatasetVersion.id == ds.head_version_id).first()
        profile = ver.profile_json if ver and ver.profile_json else {}
        issues = ver.issues_json if ver and ver.issues_json else []
        ver_count = db.query(DatasetVersion).filter(DatasetVersion.dataset_id == ds.id).count()
        return {
            "id": ds.id,
            "name": ds.name,
            "processing_location": ds.processing_location,
            "original_filename": ds.original_filename,
            "original_blob_sha256": ds.original_blob_sha256,
            "head_version_id": ds.head_version_id,
            "head_version_no": ver.version_no if ver else 0,
            "version_count": ver_count,
            "row_count": ver.row_count if ver else 0,
            "col_count": ver.col_count if ver else 0,
            "completeness_pct": profile.get("completeness_pct", 100.0),
            "issue_count": len(issues),
            "schema": ver.schema_json if ver else ds.schema_json,
            "created_at": ds.created_at.isoformat(),
            "updated_at": ds.updated_at.isoformat(),
        }

    # ------------------------------------------------------------------
    # Health & Meta
    # ------------------------------------------------------------------
    @app.get("/healthz", tags=["meta"])
    def healthz():
        return {
            "status": "ok",
            "service": "sheetpilot-api",
            "version": "1.0.0",
            "environment": settings.environment,
            "ai_configured": bool(settings.gemini_api_key),
            "max_upload_mb": settings.max_upload_mb,
            "max_rows": settings.max_rows,
        }

    @app.get("/api/v1/operations/registry", tags=["operations"])
    def operations_registry():
        return get_registry().to_public_dict()

    # ------------------------------------------------------------------
    # Auth (TRD ADR-1: Argon2id + signed bearer JWTs, Clerk-free)
    # ------------------------------------------------------------------
    @app.post("/api/v1/auth/register", tags=["auth"], status_code=201)
    def register(req: RegisterReq, db: Session = Depends(get_db)):
        email = req.email.strip().lower()
        if "@" not in email:
            raise HTTPException(status_code=422, detail="Enter a valid email address.")
        existing = db.query(User).filter(User.email == email).first()
        if existing:
            raise HTTPException(status_code=409, detail="An account with this email already exists.")
        user = User(
            email=email,
            display_name=req.display_name.strip(),
            password_hash=hash_password(req.password),
        )
        db.add(user)
        db.commit()
        db.refresh(user)
        token = create_access_token(user.id, user.email)
        return {
            "access_token": token,
            "token_type": "bearer",
            "user": {"id": user.id, "email": user.email, "display_name": user.display_name, "has_gemini_key": False},
        }

    @app.post("/api/v1/auth/login", tags=["auth"])
    def login(req: LoginReq, db: Session = Depends(get_db)):
        email = req.email.strip().lower()
        user = db.query(User).filter(User.email == email).first()
        if not user or not verify_password(req.password, user.password_hash):
            raise HTTPException(status_code=401, detail="Invalid email or password.")
        token = create_access_token(user.id, user.email)
        return {
            "access_token": token,
            "token_type": "bearer",
            "user": {
                "id": user.id,
                "email": user.email,
                "display_name": user.display_name,
                "has_gemini_key": bool(user.encrypted_gemini_key),
            },
        }

    @app.get("/api/v1/auth/me", tags=["auth"])
    def me(user: User = Depends(get_current_user)):
        return {
            "id": user.id,
            "email": user.email,
            "display_name": user.display_name,
            "has_gemini_key": bool(user.encrypted_gemini_key),
            "server_ai_available": bool(settings.gemini_api_key),
            "limits": {
                "max_upload_mb": settings.max_upload_mb,
                "max_rows": settings.max_rows,
                "max_active_datasets": settings.max_active_datasets_per_user,
            },
        }

    @app.put("/api/v1/auth/gemini-key", tags=["auth"])
    def save_gemini_key(req: GeminiKeyReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        user.encrypted_gemini_key = encrypt_secret(req.api_key.strip())
        db.commit()
        return {"saved": True, "has_gemini_key": True}

    @app.delete("/api/v1/auth/gemini-key", tags=["auth"])
    def remove_gemini_key(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        user.encrypted_gemini_key = None
        db.commit()
        return {"saved": False, "has_gemini_key": False}

    @app.post("/api/v1/auth/api-clients", tags=["auth"], status_code=201)
    def create_api_client(req: ApiClientReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        raw_token = "sp_mcp_" + secrets.token_urlsafe(32)
        client = ApiClient(
            user_id=user.id,
            client_name=req.client_name,
            token_hash=hash_api_token(raw_token),
            scopes_json=req.scopes,
        )
        db.add(client)
        db.commit()
        return {"id": client.id, "client_name": client.client_name, "scopes": client.scopes_json, "token": raw_token}

    # ------------------------------------------------------------------
    # Upload & Ingestion Pipeline (TRD §8, §10)
    # ------------------------------------------------------------------
    @app.post("/api/v1/uploads", tags=["uploads"], status_code=201)
    def init_upload(req: InitUploadReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        up = UploadSession(owner_id=user.id, filename=req.filename)
        db.add(up)
        db.commit()
        return {
            "upload_id": up.id,
            "max_upload_bytes": settings.max_upload_bytes,
            "max_rows": settings.max_rows,
        }

    @app.put("/api/v1/uploads/{upload_id}", tags=["uploads"])
    async def upload_bytes(upload_id: str, request: Request, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        up = db.query(UploadSession).filter(UploadSession.id == upload_id, UploadSession.owner_id == user.id).first()
        if not up:
            raise HTTPException(status_code=404, detail="Upload session not found.")
        raw = await request.body()
        if len(raw) > settings.max_upload_bytes:
            raise HTTPException(status_code=413, detail=f"File exceeds {settings.max_upload_mb} MB upload limit.")
        sha = hashlib.sha256(raw).hexdigest()
        blob_key = f"originals/{sha}"
        get_blob_store().put_bytes(blob_key, raw)
        up.blob_key = blob_key
        up.sha256 = sha
        up.size_bytes = len(raw)
        up.status = "uploaded"
        db.commit()
        return {"upload_id": up.id, "sha256": sha, "size_bytes": len(raw)}

    @app.post("/api/v1/uploads/{upload_id}/inspect", tags=["uploads"])
    def inspect_upload(upload_id: str, req: InspectUploadReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        up = db.query(UploadSession).filter(UploadSession.id == upload_id, UploadSession.owner_id == user.id).first()
        if not up or not up.blob_key:
            raise HTTPException(status_code=404, detail="Uploaded file not found.")
        data = get_blob_store().get_bytes(up.blob_key)
        try:
            info = inspect_bytes(up.filename, data, encoding=req.encoding, delimiter=req.delimiter, sheet_name=req.sheet_name)
        except ValueError as exc:
            raise HTTPException(status_code=415, detail=str(exc)) from exc
        up.format = info.format
        up.status = "inspected"
        db.commit()
        return info.to_dict()

    @app.post("/api/v1/datasets", tags=["datasets"], status_code=201)
    def create_dataset(req: CreateDatasetReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        active_cnt = db.query(Dataset).filter(Dataset.owner_id == user.id).count()
        if active_cnt >= settings.max_active_datasets_per_user:
            raise HTTPException(status_code=413, detail=f"Hosted dataset quota reached ({settings.max_active_datasets_per_user}). Delete an older dataset or work in Local Mode.")

        up = db.query(UploadSession).filter(UploadSession.id == req.upload_id, UploadSession.owner_id == user.id).first()
        if not up or not up.blob_key:
            raise HTTPException(status_code=404, detail="Upload session not found.")

        store = get_blob_store()
        raw = store.get_bytes(up.blob_key)
        parsed = ingest_bytes(
            up.filename,
            raw,
            max_rows=settings.max_rows,
            encoding=req.encoding,
            delimiter=req.delimiter,
            sheet_name=req.sheet_name,
            type_overrides=req.type_overrides,
        )
        profile, issues = build_profile_and_issues(parsed.table, parsed.schema)

        ds_id = new_id()
        v0_id = new_id()
        op_id = new_id()
        v0_key = f"datasets/{ds_id}/v/{v0_id}.parquet"
        store.put_table(v0_key, parsed.table)

        ds = Dataset(
            id=ds_id,
            owner_id=user.id,
            name=(req.name or up.filename).strip()[:200],
            processing_location="hosted",
            original_blob_sha256=parsed.sha256,
            original_blob_key=up.blob_key,
            original_filename=up.filename,
            head_version_id=v0_id,
            schema_json=parsed.schema,
            retention_expires_at=utcnow() + timedelta(days=settings.retention_days),
        )
        ver0 = DatasetVersion(
            id=v0_id,
            dataset_id=ds_id,
            parent_id=None,
            version_no=0,
            blob_key=v0_key,
            row_count=parsed.row_count,
            col_count=parsed.col_count,
            schema_json=parsed.schema,
            profile_json=profile,
            issues_json=issues,
            operation_id=op_id,
            label=f"Imported {up.filename}",
        )
        op0 = OperationRecord(
            id=op_id,
            dataset_id=ds_id,
            input_version_id=None,
            output_version_id=v0_id,
            op_name="import",
            params_json={"filename": up.filename, "format": parsed.format},
            rows_before=0,
            rows_after=parsed.row_count,
            rows_affected=parsed.row_count,
            actor_type="user",
            actor_id=user.id,
        )
        db.add_all([ds, ver0, op0])
        _audit(db, "user", user.id, "dataset.import", "dataset", ds_id)
        db.commit()
        return {"dataset": _dataset_summary(db, ds), "warnings": parsed.warnings}

    @app.post("/api/v1/datasets/upload", tags=["datasets"], status_code=201)
    async def quick_upload_dataset(
        file: UploadFile = File(...),
        name: str | None = Form(default=None),
        sheet_name: str | None = Form(default=None),
        encoding: str | None = Form(default=None),
        delimiter: str | None = Form(default=None),
        user: User = Depends(get_current_user),
        db: Session = Depends(get_db),
    ):
        """One-step multipart upload convenience endpoint for web & CLI."""
        raw = await file.read()
        if len(raw) > settings.max_upload_bytes:
            raise HTTPException(status_code=413, detail=f"File exceeds {settings.max_upload_mb} MB upload limit.")
        filename = file.filename or "dataset.csv"
        sha = hashlib.sha256(raw).hexdigest()
        orig_key = f"originals/{sha}"
        store = get_blob_store()
        store.put_bytes(orig_key, raw)

        up = UploadSession(
            owner_id=user.id,
            filename=filename,
            blob_key=orig_key,
            sha256=sha,
            size_bytes=len(raw),
            status="uploaded",
        )
        db.add(up)
        db.commit()
        return create_dataset(
            CreateDatasetReq(upload_id=up.id, name=name, sheet_name=sheet_name, encoding=encoding, delimiter=delimiter),
            user=user,
            db=db,
        )

    # ------------------------------------------------------------------
    # Dataset Read / Delete / Profile / Issues / Query
    # ------------------------------------------------------------------
    @app.get("/api/v1/datasets", tags=["datasets"])
    def list_datasets(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        rows = db.query(Dataset).filter(Dataset.owner_id == user.id).order_by(Dataset.updated_at.desc()).all()
        return {"datasets": [_dataset_summary(db, ds) for ds in rows]}

    @app.get("/api/v1/datasets/{dataset_id}", tags=["datasets"])
    def get_dataset(dataset_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        ds = _get_owned_dataset(db, user, dataset_id)
        return _dataset_summary(db, ds)

    @app.delete("/api/v1/datasets/{dataset_id}", tags=["datasets"])
    def delete_dataset(dataset_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        ds = _get_owned_dataset(db, user, dataset_id)
        store = get_blob_store()
        versions = db.query(DatasetVersion).filter(DatasetVersion.dataset_id == ds.id).all()
        for v in versions:
            try:
                store.delete(v.blob_key)
            except Exception:
                pass
        exports = db.query(ExportRecord).filter(ExportRecord.dataset_id == ds.id).all()
        for e in exports:
            try:
                store.delete(e.blob_key)
            except Exception:
                pass
        receipt_id = new_id()
        _audit(db, "user", user.id, "dataset.delete", "dataset", ds.id)
        db.delete(ds)
        db.commit()
        return {
            "deleted": True,
            "dataset_id": dataset_id,
            "receipt_id": receipt_id,
            "deleted_versions": len(versions),
            "timestamp": utcnow().isoformat(),
        }

    @app.get("/api/v1/datasets/{dataset_id}/versions", tags=["datasets"])
    def list_versions(dataset_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        ds = _get_owned_dataset(db, user, dataset_id)
        vers = (
            db.query(DatasetVersion)
            .filter(DatasetVersion.dataset_id == ds.id)
            .order_by(DatasetVersion.version_no.asc())
            .all()
        )
        return {
            "head_version_id": ds.head_version_id,
            "versions": [
                {
                    "id": v.id,
                    "parent_id": v.parent_id,
                    "version_no": v.version_no,
                    "row_count": v.row_count,
                    "col_count": v.col_count,
                    "label": v.label,
                    "operation_id": v.operation_id,
                    "is_head": v.id == ds.head_version_id,
                    "created_at": v.created_at.isoformat(),
                }
                for v in vers
            ],
        }

    @app.get("/api/v1/datasets/{dataset_id}/rows", tags=["datasets"])
    def get_rows(
        dataset_id: str,
        version: str | None = Query(default=None),
        offset: int = Query(default=0, ge=0),
        limit: int = Query(default=100, ge=1, le=1000),
        sort_by: str | None = Query(default=None),
        sort_dir: str = Query(default="asc"),
        search: str | None = Query(default=None),
        user: User = Depends(get_current_user),
        db: Session = Depends(get_db),
    ):
        ds = _get_owned_dataset(db, user, dataset_id)
        ver = _get_version(db, ds, version)
        tbl = get_blob_store().get_table(ver.blob_key)
        res = read_table_window(tbl, offset=offset, limit=limit, sort_by=sort_by, sort_dir=sort_dir, search=search)
        res["version_id"] = ver.id
        res["version_no"] = ver.version_no
        return res

    @app.get("/api/v1/datasets/{dataset_id}/profile", tags=["datasets"])
    def get_profile(
        dataset_id: str,
        version: str | None = Query(default=None),
        user: User = Depends(get_current_user),
        db: Session = Depends(get_db),
    ):
        ds = _get_owned_dataset(db, user, dataset_id)
        ver = _get_version(db, ds, version)
        if not ver.profile_json:
            tbl = get_blob_store().get_table(ver.blob_key)
            profile, issues = build_profile_and_issues(tbl, ver.schema_json)
            ver.profile_json = profile
            ver.issues_json = issues
            db.commit()
        return {"dataset_id": ds.id, "version_id": ver.id, "version_no": ver.version_no, "profile": ver.profile_json}

    @app.get("/api/v1/datasets/{dataset_id}/quality", tags=["datasets"])
    def get_quality(
        dataset_id: str,
        version: str | None = Query(default=None),
        user: User = Depends(get_current_user),
        db: Session = Depends(get_db),
    ):
        ds = _get_owned_dataset(db, user, dataset_id)
        ver = _get_version(db, ds, version)
        if ver.issues_json is None:
            tbl = get_blob_store().get_table(ver.blob_key)
            profile, issues = build_profile_and_issues(tbl, ver.schema_json)
            ver.profile_json = profile
            ver.issues_json = issues
            db.commit()
        return {"dataset_id": ds.id, "version_id": ver.id, "findings": ver.issues_json or []}

    @app.post("/api/v1/datasets/{dataset_id}/query", tags=["datasets"])
    def query_dataset(dataset_id: str, req: QueryReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        ds = _get_owned_dataset(db, user, dataset_id)
        ver = _get_version(db, ds, req.version_id)
        tbl = get_blob_store().get_table(ver.blob_key)
        return execute_readonly_query(tbl, req.sql, row_limit=req.row_limit)

    # ------------------------------------------------------------------
    # Preview -> Approve -> Commit Protocol (TRD §11)
    # ------------------------------------------------------------------
    @app.post("/api/v1/datasets/{dataset_id}/plans", tags=["plans"], status_code=201)
    def create_plan(dataset_id: str, req: CreatePlanReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        ds = _get_owned_dataset(db, user, dataset_id)
        ver = _get_version(db, ds)
        cols = [c["name"] for c in (ver.schema_json or [])]
        registry = get_registry()
        working_cols = list(cols)
        normalized_ops: list[dict[str, Any]] = []
        any_destructive = False

        for idx, item in enumerate(req.operations):
            op_name = item.get("operation", "")
            params = item.get("params", {})
            spec, normalized, issues = registry.validate_operation(op_name, params, working_cols, path_prefix=f"operations[{idx}]")
            if issues or spec is None:
                return _problem(
                    422,
                    "invalid_parameter",
                    "Invalid operation parameters",
                    issues[0].message if issues else "Unknown operation.",
                    [i.to_dict() for i in issues],
                )
            if spec.is_destructive_for(normalized):
                any_destructive = True
            normalized_ops.append({"operation": spec.name, "params": normalized})
            if op_name == "flag_duplicates" and normalized.get("flag_column"):
                working_cols.append(normalized["flag_column"])
            elif op_name == "combine_columns" and normalized.get("output_column"):
                working_cols.append(normalized["output_column"])
            elif op_name == "split_column" and isinstance(normalized.get("output_columns"), list):
                working_cols.extend(normalized["output_columns"])

        plan_hash = compute_plan_hash(ds.id, ver.id, normalized_ops)
        plan = Plan(
            dataset_id=ds.id,
            owner_id=user.id,
            input_version_id=ver.id,
            operations_json=normalized_ops,
            plan_hash=plan_hash,
            status="draft",
            destructive=1 if any_destructive else 0,
            expires_at=utcnow() + timedelta(minutes=settings.staged_ttl_minutes),
            created_by=user.id,
        )
        db.add(plan)
        db.commit()
        return {
            "plan_id": plan.id,
            "plan_hash": plan.plan_hash,
            "dataset_id": ds.id,
            "input_version_id": ver.id,
            "destructive": bool(plan.destructive),
            "operations": normalized_ops,
            "status": plan.status,
        }

    @app.post("/api/v1/plans/{plan_id}/preview", tags=["plans"])
    def preview_plan(plan_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        plan = db.query(Plan).filter(Plan.id == plan_id, Plan.owner_id == user.id).first()
        if not plan:
            raise HTTPException(status_code=404, detail="Plan not found.")
        ds = _get_owned_dataset(db, user, plan.dataset_id)
        if ds.head_version_id != plan.input_version_id:
            plan.status = "expired"
            db.commit()
            return _problem(409, "stale_plan", "Plan is stale", "The dataset changed since this plan was created. Create a fresh plan.")

        store = get_blob_store()
        ver = _get_version(db, ds, plan.input_version_id)
        tbl = store.get_table(ver.blob_key)
        result = execute_plan_preview(tbl, plan.operations_json, memory_limit=settings.duckdb_memory_limit)

        staged_key = f"datasets/{ds.id}/staged/{plan.plan_hash}.parquet"
        store.put_table(staged_key, result.output_table)
        plan.staged_blob_key = staged_key
        plan.preview_json = result.to_public_dict()
        plan.destructive = 1 if result.destructive else 0
        plan.status = "previewed"
        db.commit()

        token = sign_plan_token(plan.id, plan.plan_hash, ds.id, plan.input_version_id)
        return {
            "plan_id": plan.id,
            "plan_hash": plan.plan_hash,
            "plan_token": token,
            "status": plan.status,
            "preview": plan.preview_json,
        }

    @app.post("/api/v1/plans/{plan_id}/approve", tags=["plans"])
    def approve_plan(plan_id: str, req: ApprovePlanReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        plan = db.query(Plan).filter(Plan.id == plan_id, Plan.owner_id == user.id).first()
        if not plan:
            raise HTTPException(status_code=404, detail="Plan not found.")
        if plan.status != "previewed":
            raise HTTPException(status_code=409, detail=f"Plan must be previewed before approval (current status: {plan.status}).")
        approval = Approval(
            plan_id=plan.id,
            plan_hash=plan.plan_hash,
            input_version_id=plan.input_version_id,
            approver_id=user.id,
            channel=req.channel if req.channel in ("ui", "mcp", "ai-confirmed") else "ui",
        )
        plan.status = "approved"
        db.add(approval)
        _audit(db, "user", user.id, "plan.approve", "plan", plan.id)
        db.commit()
        return {"approval_id": approval.id, "plan_id": plan.id, "plan_hash": plan.plan_hash, "status": plan.status}

    @app.post("/api/v1/plans/{plan_id}/reject", tags=["plans"])
    def reject_plan(plan_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        plan = db.query(Plan).filter(Plan.id == plan_id, Plan.owner_id == user.id).first()
        if not plan:
            raise HTTPException(status_code=404, detail="Plan not found.")
        if plan.status in ("committed", "rejected"):
            raise HTTPException(status_code=409, detail=f"Plan is already {plan.status}.")
        plan.status = "rejected"
        _audit(db, "user", user.id, "plan.reject", "plan", plan.id)
        db.commit()
        return {"plan_id": plan.id, "status": plan.status}

    @app.get("/api/v1/mcp/pending-approvals", tags=["mcp"])
    def list_pending_approvals(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        """List previewed plans awaiting explicit human UI approval (Remote MCP / AI flow)."""
        plans = (
            db.query(Plan)
            .filter(Plan.owner_id == user.id, Plan.status == "previewed")
            .order_by(Plan.created_at.desc())
            .all()
        )
        items = []
        for p in plans:
            ds = db.query(Dataset).filter(Dataset.id == p.dataset_id, Dataset.owner_id == user.id).first()
            items.append(
                {
                    "plan_id": p.id,
                    "plan_hash": p.plan_hash,
                    "dataset_id": p.dataset_id,
                    "dataset_name": ds.name if ds else "Unknown",
                    "input_version_id": p.input_version_id,
                    "operations": p.operations_json,
                    "destructive": bool(p.destructive),
                    "preview": p.preview_json,
                    "expires_at": p.expires_at.isoformat(),
                    "created_at": p.created_at.isoformat(),
                }
            )
        return {"pending": items, "count": len(items)}

    @app.get("/api/v1/datasets/{dataset_id}/health-score", tags=["datasets"])
    def get_health_score(
        dataset_id: str,
        version: str | None = Query(default=None),
        user: User = Depends(get_current_user),
        db: Session = Depends(get_db),
    ):
        """Deterministic 0-100 Data Health Score (Completeness, Uniqueness, Validity, Consistency)."""
        ds = _get_owned_dataset(db, user, dataset_id)
        ver = _get_version(db, ds, version)
        if not ver.profile_json:
            tbl = get_blob_store().get_table(ver.blob_key)
            profile, issues = build_profile_and_issues(tbl, ver.schema_json)
            ver.profile_json = profile
            ver.issues_json = issues
            db.commit()
        prof = ver.profile_json or {}
        issues = ver.issues_json or []
        rows = max(int(prof.get("row_count", 1)), 1)
        cols = max(int(prof.get("col_count", 1)), 1)
        completeness = max(0, min(100, round(float(prof.get("completeness_pct", 100.0)))))
        key_dups = max([int(i.get("count", 0)) for i in issues if i.get("rule") == "DUP_KEY"] or [0])
        exact_dups = int(prof.get("exact_duplicate_count", 0))
        uniqueness = max(0, min(100, round(100 - (max(exact_dups, key_dups) / rows) * 140)))
        validity_bad = sum(int(i.get("count", 0)) for i in issues if i.get("rule") in ("EMAIL_INVALID", "PHONE_INVALID", "NUM_RANGE"))
        outliers = sum(int(i.get("count", 0)) for i in issues if i.get("rule") == "OUTLIER")
        validity = max(0, min(100, round(100 - (validity_bad / (rows * min(cols, 3))) * 220 - (outliers / rows) * 12)))
        cons_issues = [i for i in issues if i.get("rule") in ("WHITESPACE", "CATEGORY_VARIANTS", "TYPE_MIX", "DATE_AMBIG")]
        cons_bad = sum(int(i.get("count", 0)) for i in cons_issues)
        consistency = max(0, min(100, round(100 - len(cons_issues) * 4 - (cons_bad / (rows * min(cols, 4))) * 110)))
        overall = round(completeness * 0.30 + uniqueness * 0.25 + validity * 0.25 + consistency * 0.20)
        grade = "A" if overall >= 92 else "B" if overall >= 82 else "C" if overall >= 70 else "D" if overall >= 55 else "F"
        return {
            "dataset_id": ds.id,
            "version_id": ver.id,
            "overall": overall,
            "grade": grade,
            "subscores": {
                "completeness": completeness,
                "uniqueness": uniqueness,
                "validity": validity,
                "consistency": consistency,
            },
        }

    @app.post("/api/v1/plans/{plan_id}/commit", tags=["plans"])
    def commit_plan(
        plan_id: str,
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
        user: User = Depends(get_current_user),
        db: Session = Depends(get_db),
    ):
        if idempotency_key:
            existing_idem = (
                db.query(IdempotencyKey)
                .filter(IdempotencyKey.key == idempotency_key, IdempotencyKey.owner_id == user.id)
                .first()
            )
            if existing_idem:
                return existing_idem.response_json

        plan = db.query(Plan).filter(Plan.id == plan_id, Plan.owner_id == user.id).first()
        if not plan:
            raise HTTPException(status_code=404, detail="Plan not found.")
        if plan.status == "committed":
            raise HTTPException(status_code=409, detail="Plan was already committed.")
        if plan.status != "approved":
            return _problem(403, "approval_required", "Approval required", "A plan must be previewed and explicitly approved before commit.")

        approval = (
            db.query(Approval)
            .filter(Approval.plan_id == plan.id, Approval.plan_hash == plan.plan_hash)
            .first()
        )
        if not approval:
            return _problem(403, "approval_required", "Approval mismatch", "No approval record matches this plan hash.")

        # Row lock on PostgreSQL (SELECT ... FOR UPDATE)
        ds = (
            db.query(Dataset)
            .filter(Dataset.id == plan.dataset_id, Dataset.owner_id == user.id)
            .with_for_update()
            .first()
        )
        if not ds:
            raise HTTPException(status_code=404, detail="Dataset not found.")
        if ds.head_version_id != plan.input_version_id:
            plan.status = "expired"
            db.commit()
            return _problem(409, "stale_plan", "Stale plan rejected", "Dataset head version changed after approval. Re-preview and approve again.")

        exp = plan.expires_at if plan.expires_at.tzinfo else plan.expires_at.replace(tzinfo=timezone.utc)
        if exp < utcnow():
            plan.status = "expired"
            db.commit()
            return _problem(409, "plan_expired", "Plan expired", "This preview expired. Generate a fresh preview.")

        store = get_blob_store()
        if not plan.staged_blob_key or not store.exists(plan.staged_blob_key):
            raise HTTPException(status_code=409, detail="Staged preview artifact is missing. Re-run preview.")

        # Promote exact staged result verbatim so preview/commit divergence is impossible
        out_table = store.get_table(plan.staged_blob_key)
        schema_meta = [
            {
                "name": col,
                "inferred_type": "int64" if "int" in str(out_table[col].type) else ("float64" if "double" in str(out_table[col].type) or "float" in str(out_table[col].type) else ("boolean" if "bool" in str(out_table[col].type) else "string")),
                "declared_type": "int64" if "int" in str(out_table[col].type) else ("float64" if "double" in str(out_table[col].type) or "float" in str(out_table[col].type) else ("boolean" if "bool" in str(out_table[col].type) else "string")),
                "confidence": 1.0,
                "storage_type": str(out_table[col].type),
            }
            for col in out_table.column_names
            if col != "__row_id"
        ]
        profile, issues = build_profile_and_issues(out_table, schema_meta)

        max_ver_no = max(
            (v.version_no for v in db.query(DatasetVersion).filter(DatasetVersion.dataset_id == ds.id).all()),
            default=0,
        )
        new_vid = new_id()
        op_id = new_id()
        new_key = f"datasets/{ds.id}/v/{new_vid}.parquet"
        store.put_table(new_key, out_table)

        preview = plan.preview_json or {}
        op_names = [o.get("operation", "") for o in plan.operations_json]
        label = ", ".join(op_names) if len(op_names) <= 2 else f"{op_names[0]} (+{len(op_names) - 1} steps)"

        new_ver = DatasetVersion(
            id=new_vid,
            dataset_id=ds.id,
            parent_id=ds.head_version_id,
            version_no=max_ver_no + 1,
            blob_key=new_key,
            row_count=out_table.num_rows,
            col_count=len(schema_meta),
            schema_json=schema_meta,
            profile_json=profile,
            issues_json=issues,
            operation_id=op_id,
            label=label,
        )
        op_rec = OperationRecord(
            id=op_id,
            dataset_id=ds.id,
            input_version_id=ds.head_version_id,
            output_version_id=new_vid,
            op_name=label[:80],
            params_json={"operations": plan.operations_json},
            plan_hash=plan.plan_hash,
            rows_before=int(preview.get("rows_before", 0)),
            rows_after=out_table.num_rows,
            rows_affected=int(preview.get("rows_affected", 0)),
            actor_type="user" if approval.channel == "ui" else ("mcp" if approval.channel == "mcp" else "ai"),
            actor_id=user.id,
            idempotency_key=idempotency_key,
        )
        ds.head_version_id = new_vid
        ds.schema_json = schema_meta
        ds.updated_at = utcnow()
        plan.status = "committed"
        db.add_all([new_ver, op_rec])
        _audit(db, "user", user.id, "plan.commit", "dataset", ds.id)

        response_payload = {
            "operation_id": op_id,
            "op_name": label,
            "new_version_id": new_vid,
            "version_no": new_ver.version_no,
            "rows_before": op_rec.rows_before,
            "rows_after": op_rec.rows_after,
            "rows_affected": op_rec.rows_affected,
            "summary": narrate_result(
                {
                    "op_name": label,
                    "rows_before": op_rec.rows_before,
                    "rows_after": op_rec.rows_after,
                    "rows_affected": op_rec.rows_affected,
                    "version_no": new_ver.version_no,
                }
            ),
            "dataset": _dataset_summary(db, ds),
        }
        if idempotency_key:
            db.add(IdempotencyKey(key=idempotency_key, owner_id=user.id, response_json=response_payload))
        db.commit()
        return response_payload

    # ------------------------------------------------------------------
    # Undo / Redo / Restore (Version Graph Navigation — never deletes)
    # ------------------------------------------------------------------
    @app.post("/api/v1/datasets/{dataset_id}/undo", tags=["versioning"])
    def undo_version(dataset_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        ds = _get_owned_dataset(db, user, dataset_id)
        head = _get_version(db, ds)
        if not head.parent_id:
            return {"changed": False, "message": "Already at original version (v0).", "head_version_id": head.id}
        parent = _get_version(db, ds, head.parent_id)
        ds.head_version_id = parent.id
        ds.schema_json = parent.schema_json
        ds.updated_at = utcnow()
        _audit(db, "user", user.id, "version.undo", "dataset", ds.id)
        db.commit()
        return {"changed": True, "head_version_id": parent.id, "version_no": parent.version_no, "dataset": _dataset_summary(db, ds)}

    @app.post("/api/v1/datasets/{dataset_id}/redo", tags=["versioning"])
    def redo_version(dataset_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        ds = _get_owned_dataset(db, user, dataset_id)
        child = (
            db.query(DatasetVersion)
            .filter(DatasetVersion.dataset_id == ds.id, DatasetVersion.parent_id == ds.head_version_id)
            .order_by(DatasetVersion.version_no.desc())
            .first()
        )
        if not child:
            return {"changed": False, "message": "No forward version available to redo.", "head_version_id": ds.head_version_id}
        ds.head_version_id = child.id
        ds.schema_json = child.schema_json
        ds.updated_at = utcnow()
        _audit(db, "user", user.id, "version.redo", "dataset", ds.id)
        db.commit()
        return {"changed": True, "head_version_id": child.id, "version_no": child.version_no, "dataset": _dataset_summary(db, ds)}

    @app.post("/api/v1/datasets/{dataset_id}/restore", tags=["versioning"])
    def restore_version(dataset_id: str, req: RestoreReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        ds = _get_owned_dataset(db, user, dataset_id)
        target = _get_version(db, ds, req.version_id)
        ds.head_version_id = target.id
        ds.schema_json = target.schema_json
        ds.updated_at = utcnow()
        _audit(db, "user", user.id, "version.restore", "dataset", ds.id)
        db.commit()
        return {"changed": True, "head_version_id": target.id, "version_no": target.version_no, "dataset": _dataset_summary(db, ds)}

    @app.get("/api/v1/operations/history", tags=["versioning"])
    def operation_history(dataset_id: str = Query(...), user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        ds = _get_owned_dataset(db, user, dataset_id)
        ops = (
            db.query(OperationRecord)
            .filter(OperationRecord.dataset_id == ds.id)
            .order_by(OperationRecord.created_at.desc())
            .all()
        )
        return {
            "operations": [
                {
                    "id": o.id,
                    "input_version_id": o.input_version_id,
                    "output_version_id": o.output_version_id,
                    "op_name": o.op_name,
                    "params": o.params_json,
                    "plan_hash": o.plan_hash,
                    "rows_before": o.rows_before,
                    "rows_after": o.rows_after,
                    "rows_affected": o.rows_affected,
                    "status": o.status,
                    "actor_type": o.actor_type,
                    "created_at": o.created_at.isoformat(),
                }
                for o in ops
            ]
        }

    # ------------------------------------------------------------------
    # Compare, Join & Analysis Studio
    # ------------------------------------------------------------------
    @app.post("/api/v1/datasets/compare", tags=["analysis"])
    def compare_datasets_endpoint(req: CompareReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        l_ds = _get_owned_dataset(db, user, req.left_dataset_id)
        r_ds = _get_owned_dataset(db, user, req.right_dataset_id)
        l_ver = _get_version(db, l_ds, req.left_version_id)
        r_ver = _get_version(db, r_ds, req.right_version_id)
        store = get_blob_store()
        return compare_tables(store.get_table(l_ver.blob_key), store.get_table(r_ver.blob_key), req.key_columns)

    @app.post("/api/v1/datasets/join", tags=["analysis"], status_code=201)
    def join_datasets_endpoint(req: JoinReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        l_ds = _get_owned_dataset(db, user, req.left_dataset_id)
        r_ds = _get_owned_dataset(db, user, req.right_dataset_id)
        l_ver = _get_version(db, l_ds)
        r_ver = _get_version(db, r_ds)
        store = get_blob_store()
        joined, meta = join_tables(
            store.get_table(l_ver.blob_key),
            store.get_table(r_ver.blob_key),
            req.left_key,
            req.right_key,
            req.join_type,
        )
        ds_id = new_id()
        v0_id = new_id()
        op_id = new_id()
        v0_key = f"datasets/{ds_id}/v/{v0_id}.parquet"
        store.put_table(v0_key, joined)
        schema_meta = [{"name": c, "inferred_type": "string", "declared_type": "string", "confidence": 1.0} for c in meta["columns"]]
        profile, issues = build_profile_and_issues(joined, schema_meta)
        ds = Dataset(
            id=ds_id,
            owner_id=user.id,
            name=req.output_name.strip()[:200],
            processing_location="hosted",
            original_blob_sha256=hashlib.sha256(f"{l_ds.id}:{r_ds.id}:{req.join_type}".encode()).hexdigest(),
            original_blob_key=v0_key,
            original_filename=f"{req.output_name}.parquet",
            head_version_id=v0_id,
            schema_json=schema_meta,
        )
        ver0 = DatasetVersion(
            id=v0_id,
            dataset_id=ds_id,
            version_no=0,
            blob_key=v0_key,
            row_count=joined.num_rows,
            col_count=len(schema_meta),
            schema_json=schema_meta,
            profile_json=profile,
            issues_json=issues,
            operation_id=op_id,
            label=f"Join ({req.join_type}): {l_ds.name} + {r_ds.name}",
        )
        op0 = OperationRecord(
            id=op_id,
            dataset_id=ds_id,
            output_version_id=v0_id,
            op_name="join_datasets",
            params_json=req.model_dump(),
            rows_before=l_ver.row_count,
            rows_after=joined.num_rows,
            rows_affected=joined.num_rows,
            actor_type="user",
            actor_id=user.id,
        )
        db.add_all([ds, ver0, op0])
        db.commit()
        return {"dataset": _dataset_summary(db, ds), "join_meta": meta}

    @app.post("/api/v1/datasets/{dataset_id}/analyze", tags=["analysis"])
    def analyze_endpoint(dataset_id: str, analysis: dict[str, Any], user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        ds = _get_owned_dataset(db, user, dataset_id)
        ver = _get_version(db, ds, analysis.get("version_id"))
        tbl = get_blob_store().get_table(ver.blob_key)
        return analyze_dataset(tbl, analysis)

    # ------------------------------------------------------------------
    # Exports (Formula-injection sanitized by default)
    # ------------------------------------------------------------------
    @app.post("/api/v1/datasets/{dataset_id}/exports", tags=["exports"], status_code=201)
    def create_export(dataset_id: str, req: ExportReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        ds = _get_owned_dataset(db, user, dataset_id)
        ver = _get_version(db, ds, req.version_id)
        store = get_blob_store()
        safe_name = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in ds.name.rsplit(".", 1)[0])[:64] or "dataset"

        if req.format == "html_report":
            ops = db.query(OperationRecord).filter(OperationRecord.dataset_id == ds.id).order_by(OperationRecord.created_at.asc()).all()
            hist = [
                {"version_no": idx, "op_name": o.op_name, "rows_before": o.rows_before, "rows_after": o.rows_after, "rows_affected": o.rows_affected, "actor_type": o.actor_type}
                for idx, o in enumerate(ops)
            ]
            data = build_html_report(ds.name, ver.version_no, ver.profile_json or {}, ver.issues_json or [], hist)
            content_type = "text/html; charset=utf-8"
            ext = "html"
        else:
            tbl = store.get_table(ver.blob_key)
            data, content_type, ext = export_table(
                tbl, req.format, columns=req.columns, sanitize_formulas=req.sanitize_formulas, utf8_bom=req.utf8_bom
            )

        export_id = new_id()
        filename = f"{safe_name}_v{ver.version_no}.{ext}"
        blob_key = f"exports/{export_id}/{filename}"
        store.put_bytes(blob_key, data)
        rec = ExportRecord(
            id=export_id,
            dataset_id=ds.id,
            dataset_version_id=ver.id,
            owner_id=user.id,
            format=req.format,
            filename=filename,
            content_type=content_type,
            blob_key=blob_key,
            expires_at=utcnow() + timedelta(minutes=settings.export_ttl_minutes),
        )
        db.add(rec)
        _audit(db, "user", user.id, "dataset.export", "dataset", ds.id)
        db.commit()
        return {
            "export_id": export_id,
            "filename": filename,
            "size_bytes": len(data),
            "download_url": f"/api/v1/exports/{export_id}/download",
            "expires_at": rec.expires_at.isoformat(),
        }

    @app.get("/api/v1/exports/{export_id}/download", tags=["exports"])
    def download_export(export_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        rec = db.query(ExportRecord).filter(ExportRecord.id == export_id, ExportRecord.owner_id == user.id).first()
        if not rec:
            raise HTTPException(status_code=404, detail="Export not found.")
        data = get_blob_store().get_bytes(rec.blob_key)
        return Response(
            content=data,
            media_type=rec.content_type,
            headers={"Content-Disposition": f'attachment; filename="{rec.filename}"'},
        )

    # ------------------------------------------------------------------
    # Workflows (Saved recipes & schema-validated replay)
    # ------------------------------------------------------------------
    @app.get("/api/v1/workflows", tags=["workflows"])
    def list_workflows(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        wfs = db.query(Workflow).filter(Workflow.owner_id == user.id).order_by(Workflow.created_at.desc()).all()
        return {
            "workflows": [
                {
                    "id": w.id,
                    "name": w.name,
                    "description": w.description,
                    "operations": w.definition_json,
                    "required_columns": w.schema_requirements_json,
                    "created_at": w.created_at.isoformat(),
                }
                for w in wfs
            ]
        }

    @app.post("/api/v1/workflows", tags=["workflows"], status_code=201)
    def create_workflow(req: CreateWorkflowReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        wf = Workflow(
            owner_id=user.id,
            name=req.name.strip(),
            description=req.description.strip(),
            definition_json=req.operations,
            schema_requirements_json=req.required_columns,
        )
        db.add(wf)
        db.commit()
        return {"id": wf.id, "name": wf.name, "operations": wf.definition_json, "required_columns": wf.schema_requirements_json}

    @app.post("/api/v1/workflows/{workflow_id}/replay", tags=["workflows"])
    def replay_workflow(workflow_id: str, req: ReplayWorkflowReq, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        wf = db.query(Workflow).filter(Workflow.id == workflow_id, Workflow.owner_id == user.id).first()
        if not wf:
            raise HTTPException(status_code=404, detail="Workflow not found.")
        return create_plan(req.dataset_id, CreatePlanReq(operations=wf.definition_json), user=user, db=db)

    # ------------------------------------------------------------------
    # Optional Gemini AI Planner (NEVER writes data!)
    # ------------------------------------------------------------------
    @app.post("/api/v1/ai/plan", tags=["ai"])
    def ai_plan(
        req: AIPlanReq,
        x_gemini_api_key: str | None = Header(default=None, alias="X-Gemini-API-Key"),
        user: User = Depends(get_current_user),
        db: Session = Depends(get_db),
    ):
        if not settings.ai_enabled:
            raise HTTPException(status_code=503, detail="AI assistant is disabled on this server.")

        # Priority: explicit session header -> user's encrypted server-side key -> server env key
        api_key = ""
        if x_gemini_api_key:
            api_key = x_gemini_api_key.strip()
        elif user.encrypted_gemini_key:
            api_key = decrypt_secret(user.encrypted_gemini_key)
        elif settings.gemini_api_key:
            api_key = settings.gemini_api_key

        if req.dataset_id:
            ds = _get_owned_dataset(db, user, req.dataset_id)
            ver = _get_version(db, ds)
            schema = ver.schema_json or []
            profile = ver.profile_json
            samples = req.sample_rows
            if req.payload_level >= 3 and not samples:
                tbl = get_blob_store().get_table(ver.blob_key)
                samples = read_table_window(tbl, offset=0, limit=5)["rows"]
        else:
            schema = req.schema_override or []
            profile = req.profile_override
            samples = req.sample_rows

        result = generate_plan(
            instruction=req.instruction,
            schema=schema,
            api_key=api_key,
            model=settings.gemini_model,
            payload_level=req.payload_level,
            profile=profile,
            sample_rows=samples,
            masked_columns=req.masked_columns,
        )
        _audit(db, "ai", user.id, "ai.plan", "dataset", req.dataset_id or "none", result="ok" if result.ok else "error")
        db.commit()
        return result.to_dict()

    # ------------------------------------------------------------------
    # Observability, LLMOps & Debug Audit Endpoints
    # ------------------------------------------------------------------
    @app.get("/api/v1/observability/summary", tags=["observability"])
    def observability_summary(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        dataset_count = db.query(Dataset).filter(Dataset.owner_id == user.id).count()
        dataset_ids = [d.id for d in db.query(Dataset.id).filter(Dataset.owner_id == user.id).all()]
        version_count = db.query(DatasetVersion).filter(DatasetVersion.dataset_id.in_(dataset_ids)).count() if dataset_ids else 0
        op_count = db.query(OperationRecord).filter(OperationRecord.dataset_id.in_(dataset_ids)).count() if dataset_ids else 0
        pending_count = db.query(Plan).filter(Plan.owner_id == user.id, Plan.status == "previewed").count()
        audit_rows = db.query(AuditLog).filter(AuditLog.actor_id == user.id).all()
        ai_calls = sum(1 for a in audit_rows if a.action == "ai.plan")
        errors = sum(1 for a in audit_rows if a.result != "ok")
        return {
            "dataset_count": dataset_count,
            "version_count": version_count,
            "operation_count": op_count,
            "pending_mcp_approvals": pending_count,
            "audit_event_count": len(audit_rows),
            "ai_calls": ai_calls,
            "error_count": errors,
        }

    @app.get("/api/v1/observability/events", tags=["observability"])
    def observability_events(limit: int = Query(default=100, ge=1, le=500), user: User = Depends(get_current_user), db: Session = Depends(get_db)):
        rows = (
            db.query(AuditLog)
            .filter(AuditLog.actor_id == user.id)
            .order_by(AuditLog.ts.desc())
            .limit(limit)
            .all()
        )
        return {
            "events": [
                {
                    "id": r.id,
                    "ts": r.ts.isoformat(),
                    "actor_type": r.actor_type,
                    "action": r.action,
                    "resource_type": r.resource_type,
                    "resource_id": r.resource_id,
                    "result": r.result,
                }
                for r in rows
            ]
        }

    return app


app = create_app()


def run() -> None:
    import uvicorn

    uvicorn.run("services.api.main:app", host="0.0.0.0", port=8000, reload=False)

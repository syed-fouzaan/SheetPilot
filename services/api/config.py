"""Application settings loaded from environment variables (TRD §19.2)."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    environment: str = "development"
    secret_key: str = "dev-insecure-secret-key-change-in-production-min-32-chars"
    kek_secret: str = ""
    access_token_ttl_minutes: int = 60
    plan_token_ttl_minutes: int = 15

    database_url: str = "sqlite:///./data/sheetpilot.db"
    redis_url: str = ""

    blob_backend: str = "local"  # "local" | "s3"
    local_blob_dir: str = "./data/blobs"
    s3_endpoint: str = ""
    s3_bucket: str = ""
    s3_access_key: str = ""
    s3_secret_key: str = ""
    s3_region: str = "us-east-1"

    max_upload_mb: int = 25
    max_rows: int = 100_000
    max_versions_per_dataset: int = 50
    max_active_datasets_per_user: int = 10
    max_saved_workflows_per_user: int = 25
    duckdb_memory_limit: str = "512MB"

    retention_days: int = 30
    staged_ttl_minutes: int = 60
    export_ttl_minutes: int = 30

    allowed_origins: str = "http://localhost:3000,http://127.0.0.1:3000"

    ai_enabled: bool = True
    gemini_api_key: str = ""
    gemini_model: str = "gemini-2.5-flash"

    mcp_enabled: bool = True
    mcp_workspace_dir: str = "./data/mcp_workspace"
    oauth_issuer: str = "http://localhost:8000"

    telemetry_enabled: bool = False

    @property
    def cors_origins(self) -> list[str]:
        return [o.strip() for o in self.allowed_origins.split(",") if o.strip()]

    @property
    def normalized_database_url(self) -> str:
        url = self.database_url.strip()
        # Render / Heroku sometimes issue postgres:// URLs; SQLAlchemy 2 requires postgresql+psycopg://
        if url.startswith("postgres://"):
            return url.replace("postgres://", "postgresql+psycopg://", 1)
        if url.startswith("postgresql://") and "+psycopg" not in url:
            return url.replace("postgresql://", "postgresql+psycopg://", 1)
        return url

    @property
    def max_upload_bytes(self) -> int:
        return self.max_upload_mb * 1024 * 1024

    def ensure_local_dirs(self) -> None:
        Path(self.local_blob_dir).mkdir(parents=True, exist_ok=True)
        if self.normalized_database_url.startswith("sqlite:///"):
            db_path = self.normalized_database_url.replace("sqlite:///", "", 1)
            if db_path and db_path != ":memory:":
                Path(db_path).parent.mkdir(parents=True, exist_ok=True)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    settings = Settings()
    settings.ensure_local_dirs()
    return settings

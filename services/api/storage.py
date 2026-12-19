"""Blob storage adapter (TRD §7.2): local disk (content-addressed) or S3-compatible."""

from __future__ import annotations

import io
from pathlib import Path
from typing import Protocol

import pyarrow as pa
import pyarrow.parquet as pq

from .config import get_settings


class BlobStore(Protocol):
    def put_bytes(self, key: str, data: bytes) -> None: ...
    def get_bytes(self, key: str) -> bytes: ...
    def delete(self, key: str) -> None: ...
    def exists(self, key: str) -> bool: ...
    def put_table(self, key: str, table: pa.Table) -> None: ...
    def get_table(self, key: str) -> pa.Table: ...


def _sanitize_key(key: str) -> str:
    clean = key.replace("\\", "/").lstrip("/")
    if ".." in clean.split("/") or "\x00" in clean:
        raise ValueError("Invalid blob key (path traversal blocked).")
    return clean


class LocalBlobStore:
    def __init__(self, root: str | Path) -> None:
        self._root = Path(root).resolve()
        self._root.mkdir(parents=True, exist_ok=True)

    def _resolve(self, key: str) -> Path:
        clean = _sanitize_key(key)
        target = (self._root / clean).resolve()
        if not str(target).startswith(str(self._root)):
            raise ValueError("Blob path escaped storage root.")
        return target

    def put_bytes(self, key: str, data: bytes) -> None:
        path = self._resolve(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)

    def get_bytes(self, key: str) -> bytes:
        return self._resolve(key).read_bytes()

    def delete(self, key: str) -> None:
        path = self._resolve(key)
        if path.exists():
            path.unlink()

    def exists(self, key: str) -> bool:
        return self._resolve(key).exists()

    def put_table(self, key: str, table: pa.Table) -> None:
        buf = io.BytesIO()
        pq.write_table(table, buf, compression="zstd")
        self.put_bytes(key, buf.getvalue())

    def get_table(self, key: str) -> pa.Table:
        data = self.get_bytes(key)
        return pq.read_table(io.BytesIO(data))


class S3BlobStore:
    def __init__(self, bucket: str, endpoint: str = "", access_key: str = "", secret_key: str = "", region: str = "us-east-1") -> None:
        import boto3  # type: ignore[import-untyped]

        self._bucket = bucket
        kwargs = {"region_name": region}
        if endpoint:
            kwargs["endpoint_url"] = endpoint
        if access_key and secret_key:
            kwargs["aws_access_key_id"] = access_key
            kwargs["aws_secret_access_key"] = secret_key
        self._client = boto3.client("s3", **kwargs)

    def put_bytes(self, key: str, data: bytes) -> None:
        self._client.put_object(Bucket=self._bucket, Key=_sanitize_key(key), Body=data)

    def get_bytes(self, key: str) -> bytes:
        resp = self._client.get_object(Bucket=self._bucket, Key=_sanitize_key(key))
        return resp["Body"].read()

    def delete(self, key: str) -> None:
        self._client.delete_object(Bucket=self._bucket, Key=_sanitize_key(key))

    def exists(self, key: str) -> bool:
        try:
            self._client.head_object(Bucket=self._bucket, Key=_sanitize_key(key))
            return True
        except Exception:
            return False

    def put_table(self, key: str, table: pa.Table) -> None:
        buf = io.BytesIO()
        pq.write_table(table, buf, compression="zstd")
        self.put_bytes(key, buf.getvalue())

    def get_table(self, key: str) -> pa.Table:
        return pq.read_table(io.BytesIO(self.get_bytes(key)))


_blob_store: BlobStore | None = None


def get_blob_store() -> BlobStore:
    global _blob_store
    if _blob_store is None:
        s = get_settings()
        if s.blob_backend == "s3" and s.s3_bucket:
            _blob_store = S3BlobStore(
                bucket=s.s3_bucket,
                endpoint=s.s3_endpoint,
                access_key=s.s3_access_key,
                secret_key=s.s3_secret_key,
                region=s.s3_region,
            )
        else:
            _blob_store = LocalBlobStore(s.local_blob_dir)
    return _blob_store

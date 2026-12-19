"""Integration tests for FastAPI lifecycle, auth isolation, and preview-approve-commit."""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample-data"


@pytest.fixture()
def client(tmp_path: Path):
    os.environ["DATABASE_URL"] = f"sqlite:///{tmp_path / 'test.db'}"
    os.environ["LOCAL_BLOB_DIR"] = str(tmp_path / "blobs")
    os.environ["SECRET_KEY"] = "test-secret-key-at-least-32-characters-long"
    # Reset cached singletons
    import services.api.config as cfg
    import services.api.db as dbmod
    import services.api.storage as stmod

    cfg.get_settings.cache_clear()
    dbmod._engine = None
    dbmod._SessionLocal = None
    stmod._blob_store = None

    from services.api.main import create_app

    app = create_app()
    with TestClient(app) as c:
        yield c


def _auth_header(client: TestClient, email: str) -> dict[str, str]:
    r = client.post("/api/v1/auth/register", json={"email": email, "password": "StrongPassword123!", "display_name": "Tester"})
    assert r.status_code == 201, r.text
    token = r.json()["access_token"]
    return {"Authorization": f"Bearer {token}"}


def test_full_end_to_end_lifecycle_and_tenant_isolation(client: TestClient):
    h1 = _auth_header(client, "alice@example.com")
    h2 = _auth_header(client, "bob@example.com")

    # Health check
    assert client.get("/healthz").json()["status"] == "ok"

    # Upload messy customers CSV
    csv_bytes = (SAMPLE_DIR / "customers_messy.csv").read_bytes()
    up = client.post(
        "/api/v1/datasets/upload",
        headers=h1,
        files={"file": ("customers_messy.csv", csv_bytes, "text/csv")},
    )
    assert up.status_code == 201, up.text
    ds_id = up.json()["dataset"]["id"]
    assert up.json()["dataset"]["row_count"] == 20

    # Cross-user access MUST return 404 (never reveal existence)
    assert client.get(f"/api/v1/datasets/{ds_id}", headers=h2).status_code == 404

    # Profile & quality findings
    prof = client.get(f"/api/v1/datasets/{ds_id}/profile", headers=h1)
    assert prof.status_code == 200
    assert prof.json()["profile"]["row_count"] == 20

    qual = client.get(f"/api/v1/datasets/{ds_id}/quality", headers=h1)
    assert qual.status_code == 200
    assert len(qual.json()["findings"]) >= 3

    # Create plan -> Preview -> Attempting commit WITHOUT approval MUST fail!
    plan = client.post(
        f"/api/v1/datasets/{ds_id}/plans",
        headers=h1,
        json={"operations": [{"operation": "remove_duplicates", "params": {"columns": ["customer_id"], "keep": "first", "trim": True, "case_sensitive": False}}]},
    )
    assert plan.status_code == 201, plan.text
    plan_id = plan.json()["plan_id"]

    prev = client.post(f"/api/v1/plans/{plan_id}/preview", headers=h1)
    assert prev.status_code == 200
    assert prev.json()["preview"]["rows_after"] == 18

    # Blocked without approval!
    blocked = client.post(f"/api/v1/plans/{plan_id}/commit", headers=h1)
    assert blocked.status_code == 403

    # Approve -> Commit with idempotency key
    appr = client.post(f"/api/v1/plans/{plan_id}/approve", headers=h1, json={"channel": "ui"})
    assert appr.status_code == 200

    c1 = client.post(f"/api/v1/plans/{plan_id}/commit", headers={**h1, "Idempotency-Key": "idem-001"})
    assert c1.status_code == 200, c1.text
    assert c1.json()["rows_after"] == 18
    assert c1.json()["version_no"] == 1

    # Retrying with same idempotency key returns identical result without duplicating version
    c2 = client.post(f"/api/v1/plans/{plan_id}/commit", headers={**h1, "Idempotency-Key": "idem-001"})
    assert c2.status_code == 200
    assert c2.json()["new_version_id"] == c1.json()["new_version_id"]

    # Undo -> back to v0 (20 rows)
    u = client.post(f"/api/v1/datasets/{ds_id}/undo", headers=h1)
    assert u.status_code == 200
    assert u.json()["dataset"]["row_count"] == 20

    # Redo -> forward to v1 (18 rows)
    rd = client.post(f"/api/v1/datasets/{ds_id}/redo", headers=h1)
    assert rd.status_code == 200
    assert rd.json()["dataset"]["row_count"] == 18

    # Export CSV & HTML quality report
    exp = client.post(f"/api/v1/datasets/{ds_id}/exports", headers=h1, json={"format": "csv"})
    assert exp.status_code == 201
    dl = client.get(exp.json()["download_url"], headers=h1)
    assert dl.status_code == 200
    assert b"customer_id" in dl.content

    rep = client.post(f"/api/v1/datasets/{ds_id}/exports", headers=h1, json={"format": "html_report"})
    assert rep.status_code == 201
    rep_dl = client.get(rep.json()["download_url"], headers=h1)
    assert b"SheetPilot Quality Report" in rep_dl.content

    # Delete dataset returns receipt
    deleted = client.delete(f"/api/v1/datasets/{ds_id}", headers=h1)
    assert deleted.status_code == 200
    assert deleted.json()["deleted"] is True
    assert client.get(f"/api/v1/datasets/{ds_id}", headers=h1).status_code == 404


def test_health_score_and_pending_mcp_approvals_queue(client: TestClient):
    h1 = _auth_header(client, "carol@example.com")
    csv_bytes = (SAMPLE_DIR / "customers_messy.csv").read_bytes()
    up = client.post(
        "/api/v1/datasets/upload",
        headers=h1,
        files={"file": ("customers_messy.csv", csv_bytes, "text/csv")},
    )
    ds_id = up.json()["dataset"]["id"]

    # Health score endpoint returns 0..100 & grade
    hs = client.get(f"/api/v1/datasets/{ds_id}/health-score", headers=h1)
    assert hs.status_code == 200
    assert 0 <= hs.json()["overall"] <= 100
    assert hs.json()["grade"] in ("A", "B", "C", "D", "F")

    # Previewed plan appears in pending approvals queue -> can be rejected cleanly
    plan = client.post(
        f"/api/v1/datasets/{ds_id}/plans",
        headers=h1,
        json={"operations": [{"operation": "normalize_text", "params": {"columns": ["customer_name"], "trim": True}}]},
    )
    plan_id = plan.json()["plan_id"]
    client.post(f"/api/v1/plans/{plan_id}/preview", headers=h1)

    pending = client.get("/api/v1/mcp/pending-approvals", headers=h1)
    assert pending.status_code == 200
    assert any(p["plan_id"] == plan_id for p in pending.json()["pending"])

    rej = client.post(f"/api/v1/plans/{plan_id}/reject", headers=h1)
    assert rej.status_code == 200
    assert rej.json()["status"] == "rejected"

    pending_after = client.get("/api/v1/mcp/pending-approvals", headers=h1)
    assert not any(p["plan_id"] == plan_id for p in pending_after.json()["pending"])

    # Observability summary & events reflect real actions
    obs = client.get("/api/v1/observability/summary", headers=h1)
    assert obs.status_code == 200
    assert obs.json()["dataset_count"] == 1
    assert obs.json()["audit_event_count"] >= 1

    ev = client.get("/api/v1/observability/events", headers=h1)
    assert ev.status_code == 200
    assert len(ev.json()["events"]) >= 1

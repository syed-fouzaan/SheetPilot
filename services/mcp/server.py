"""SheetPilot Local MCP Server (stdio transport) — TRD §15.

Runs against CSV/XLSX/JSON files placed inside an explicitly configured workspace
directory (`MCP_WORKSPACE_DIR`). Never exposes arbitrary filesystem paths, shell,
or code execution. Write operations require a valid plan_token bound to a preview.

Usage:
  MCP_WORKSPACE_DIR=./sample-data python -m services.mcp.server
"""

from __future__ import annotations

import hashlib
import os
import time
from pathlib import Path
from typing import Any

from services.processing import (
    analyze_dataset,
    build_profile_and_issues,
    compare_tables,
    compute_plan_hash,
    execute_plan_preview,
    export_table,
    ingest_bytes,
)

SUPPORTED_EXTS = {".csv", ".xlsx", ".json", ".ndjson"}


class LocalWorkspaceState:
    """In-process versioned store scoped strictly to MCP_WORKSPACE_DIR."""

    def __init__(self, workspace_dir: Path) -> None:
        self.root = workspace_dir.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self._datasets: dict[str, dict[str, Any]] = {}
        self._pending_plans: dict[str, dict[str, Any]] = {}
        self._idempotency: dict[str, dict[str, Any]] = {}
        self.refresh()

    def refresh(self) -> None:
        for path in sorted(self.root.iterdir()):
            if not path.is_file() or path.suffix.lower() not in SUPPORTED_EXTS:
                continue
            ds_id = path.stem
            if ds_id in self._datasets:
                continue
            raw = path.read_bytes()
            parsed = ingest_bytes(path.name, raw)
            profile, issues = build_profile_and_issues(parsed.table, parsed.schema)
            v0_id = f"{ds_id}_v0"
            self._datasets[ds_id] = {
                "id": ds_id,
                "name": path.name,
                "head_version_id": v0_id,
                "versions": {
                    v0_id: {
                        "id": v0_id,
                        "version_no": 0,
                        "table": parsed.table,
                        "schema": parsed.schema,
                        "profile": profile,
                        "issues": issues,
                    }
                },
                "history": [],
            }

    def get_dataset(self, dataset_id: str) -> dict[str, Any]:
        self.refresh()
        ds = self._datasets.get(dataset_id)
        if not ds:
            raise ValueError(f"Dataset '{dataset_id}' not found in workspace.")
        return ds


def create_local_mcp_server(workspace_dir: str | None = None):
    try:
        from mcp.server.fastmcp import FastMCP  # type: ignore[import-untyped]
    except ImportError as exc:
        raise RuntimeError(
            "Official Python MCP SDK is not installed. Run `pip install 'sheetpilot[mcp]'`."
        ) from exc

    ws_path = Path(workspace_dir or os.environ.get("MCP_WORKSPACE_DIR", "./sample-data"))
    state = LocalWorkspaceState(ws_path)
    mcp = FastMCP("SheetPilot")

    @mcp.tool()
    def list_datasets() -> dict[str, Any]:
        """List registered datasets inside the configured SheetPilot workspace directory."""
        state.refresh()
        return {
            "datasets": [
                {
                    "id": ds["id"],
                    "name": ds["name"],
                    "head_version": ds["head_version_id"],
                    "rows": ds["versions"][ds["head_version_id"]]["table"].num_rows,
                    "cols": len(ds["versions"][ds["head_version_id"]]["schema"]),
                }
                for ds in state._datasets.values()
            ]
        }

    @mcp.tool()
    def profile_dataset(dataset_id: str) -> dict[str, Any]:
        """Return deterministic column profile stats for the current head version."""
        ds = state.get_dataset(dataset_id)
        ver = ds["versions"][ds["head_version_id"]]
        return {"dataset_id": dataset_id, "version_id": ver["id"], "profile": ver["profile"]}

    @mcp.tool()
    def get_data_quality_report(dataset_id: str) -> dict[str, Any]:
        """Return detected data-quality findings with row references (never alters data)."""
        ds = state.get_dataset(dataset_id)
        ver = ds["versions"][ds["head_version_id"]]
        return {"dataset_id": dataset_id, "version_id": ver["id"], "findings": ver["issues"]}

    @mcp.tool()
    def find_duplicates(dataset_id: str, columns: list[str], trim: bool = True, case_sensitive: bool = False) -> dict[str, Any]:
        """Preview duplicate detection across selected key columns without modifying the dataset."""
        ds = state.get_dataset(dataset_id)
        ver = ds["versions"][ds["head_version_id"]]
        preview = execute_plan_preview(
            ver["table"],
            [{"operation": "flag_duplicates", "params": {"columns": columns, "flag_column": "__sp_dup_check", "trim": trim, "case_sensitive": case_sensitive}}],
        )
        flagged = sum(1 for r in preview.output_table["__sp_dup_check"].to_pylist() if r)
        return {"dataset_id": dataset_id, "columns": columns, "duplicate_rows": flagged, "total_rows": ver["table"].num_rows}

    @mcp.tool()
    def preview_transformation(dataset_id: str, operations: list[dict[str, Any]]) -> dict[str, Any]:
        """Validate & preview a transformation plan, returning a plan_token bound to the dataset version."""
        ds = state.get_dataset(dataset_id)
        ver = ds["versions"][ds["head_version_id"]]
        preview = execute_plan_preview(ver["table"], operations)
        plan_hash = compute_plan_hash(dataset_id, ver["id"], operations)
        token = hashlib.sha256(f"{plan_hash}:{time.time_ns()}".encode()).hexdigest()[:32]
        state._pending_plans[token] = {
            "dataset_id": dataset_id,
            "input_version_id": ver["id"],
            "plan_hash": plan_hash,
            "operations": operations,
            "preview": preview,
            "expires_at": time.time() + 900,
        }
        return {
            "plan_token": token,
            "plan_hash": plan_hash,
            "requires_approval": True,
            "preview": preview.to_public_dict(),
        }

    @mcp.tool()
    def analyze_dataset_tool(dataset_id: str, analysis: dict[str, Any]) -> dict[str, Any]:
        """Run allow-listed deterministic analyses (group_by, histogram, correlation, box_plot, frequency)."""
        ds = state.get_dataset(dataset_id)
        ver = ds["versions"][ds["head_version_id"]]
        return analyze_dataset(ver["table"], analysis)

    @mcp.tool()
    def compare_datasets_tool(left_dataset_id: str, right_dataset_id: str, key_columns: list[str]) -> dict[str, Any]:
        """Compare two datasets by selected key columns."""
        left = state.get_dataset(left_dataset_id)
        right = state.get_dataset(right_dataset_id)
        return compare_tables(
            left["versions"][left["head_version_id"]]["table"],
            right["versions"][right["head_version_id"]]["table"],
            key_columns,
        )

    @mcp.tool()
    def apply_transformation(plan_token: str, idempotency_key: str) -> dict[str, Any]:
        """Commit a previously previewed plan using its plan_token and an idempotency key."""
        if idempotency_key in state._idempotency:
            return state._idempotency[idempotency_key]
        plan = state._pending_plans.get(plan_token)
        if not plan or plan["expires_at"] < time.time():
            raise ValueError("Invalid or expired plan_token. Call preview_transformation first.")
        ds = state.get_dataset(plan["dataset_id"])
        if ds["head_version_id"] != plan["input_version_id"]:
            raise ValueError("stale_plan: dataset head changed after preview. Re-run preview_transformation.")
        preview = plan["preview"]
        next_no = len(ds["versions"])
        new_vid = f"{ds['id']}_v{next_no}"
        profile, issues = build_profile_and_issues(preview.output_table)
        ds["versions"][new_vid] = {
            "id": new_vid,
            "version_no": next_no,
            "table": preview.output_table,
            "schema": [{"name": c, "declared_type": "string"} for c in preview.output_table.column_names if c != "__row_id"],
            "profile": profile,
            "issues": issues,
        }
        ds["head_version_id"] = new_vid
        record = {
            "operation_id": f"op_{next_no}",
            "new_version_id": new_vid,
            "rows_before": preview.rows_before,
            "rows_after": preview.rows_after,
            "rows_affected": preview.rows_affected,
            "plan_hash": plan["plan_hash"],
        }
        ds["history"].append(record)
        state._idempotency[idempotency_key] = record
        state._pending_plans.pop(plan_token, None)
        return record

    @mcp.tool()
    def get_operation_history(dataset_id: str) -> dict[str, Any]:
        """Retrieve committed operation history for a dataset."""
        ds = state.get_dataset(dataset_id)
        return {"dataset_id": dataset_id, "history": ds["history"]}

    @mcp.tool()
    def export_dataset(dataset_id: str, format: str = "csv") -> dict[str, Any]:
        """Export the current head version to a sanitized file inside workspace/exports/."""
        ds = state.get_dataset(dataset_id)
        ver = ds["versions"][ds["head_version_id"]]
        data, content_type, ext = export_table(ver["table"], format, sanitize_formulas=True)
        out_dir = state.root / "exports"
        out_dir.mkdir(exist_ok=True)
        out_file = out_dir / f"{dataset_id}_v{ver['version_no']}.{ext}"
        out_file.write_bytes(data)
        return {"path": str(out_file), "size_bytes": len(data), "content_type": content_type}

    return mcp


def main() -> None:
    server = create_local_mcp_server()
    server.run(transport="stdio")


if __name__ == "__main__":
    main()

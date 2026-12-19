"""SheetPilot deterministic processing & application service layer.

Boundary rule (TRD §4): processing NEVER imports from api, ai, or mcp.
"""

from .registry import OperationRegistry, OperationSpec, ValidationIssue, get_registry
from .renderer import RenderedOperation, compute_plan_hash, render_operation_sql
from .ingestion import InspectionResult, ParsedDataset, ingest_bytes, inspect_bytes
from .profiler import build_profile_and_issues
from .exporter import export_table, build_html_report, sanitize_cell
from .engine import (
    analyze_dataset,
    compare_tables,
    execute_plan_preview,
    execute_readonly_query,
    join_tables,
    read_table_window,
)

__all__ = [
    "OperationRegistry",
    "OperationSpec",
    "ValidationIssue",
    "get_registry",
    "RenderedOperation",
    "compute_plan_hash",
    "render_operation_sql",
    "InspectionResult",
    "ParsedDataset",
    "ingest_bytes",
    "inspect_bytes",
    "build_profile_and_issues",
    "export_table",
    "build_html_report",
    "sanitize_cell",
    "analyze_dataset",
    "compare_tables",
    "execute_plan_preview",
    "execute_readonly_query",
    "join_tables",
    "read_table_window",
]

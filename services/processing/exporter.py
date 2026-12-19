"""Safe dataset & report exporter (PRD v2.0 §7.7; TRD §16).

Exports CSV (UTF-8, optional BOM), XLSX, JSON, and printable HTML Quality Reports.
Formula-injection sanitization prefixes cells starting with =, +, -, @, tab, or CR
with a single quote by default.
"""

from __future__ import annotations

import csv
import html
import io
import json
from datetime import datetime, timezone
from typing import Any

import openpyxl
import pyarrow as pa

from .renderer import ROW_ID_COL

FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


def sanitize_cell(value: Any, enabled: bool = True) -> Any:
    """Neutralize spreadsheet formula injection payloads."""
    if not enabled or not isinstance(value, str) or not value:
        return value
    if value[0] in FORMULA_PREFIXES:
        return "'" + value
    return value


def export_table(
    table: pa.Table,
    fmt: str,
    columns: list[str] | None = None,
    sanitize_formulas: bool = True,
    utf8_bom: bool = False,
) -> tuple[bytes, str, str]:
    """Export a PyArrow table to bytes. Returns (data, content_type, file_extension)."""
    user_cols = [c for c in table.column_names if c != ROW_ID_COL]
    if columns:
        selected = [c for c in columns if c in user_cols]
        if not selected:
            raise ValueError("No valid columns selected for export.")
    else:
        selected = user_cols

    rows_dict = table.select(selected).to_pylist()
    fmt_lower = fmt.lower()

    if fmt_lower == "csv":
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(selected)
        for row in rows_dict:
            writer.writerow(
                ["" if row[c] is None else sanitize_cell(str(row[c]), sanitize_formulas) for c in selected]
            )
        raw = buf.getvalue()
        enc = "utf-8-sig" if utf8_bom else "utf-8"
        return raw.encode(enc), "text/csv; charset=utf-8", "csv"

    if fmt_lower == "json":
        cleaned = []
        for row in rows_dict:
            cleaned.append({c: sanitize_cell(row[c], False) for c in selected})
        payload = json.dumps(cleaned, indent=2, ensure_ascii=False, default=str).encode("utf-8")
        return payload, "application/json; charset=utf-8", "json"

    if fmt_lower == "xlsx":
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = "SheetPilot Export"
        ws.append([sanitize_cell(c, sanitize_formulas) for c in selected])
        for row in rows_dict:
            ws.append(
                [sanitize_cell(row[c], sanitize_formulas) if isinstance(row[c], str) else row[c] for c in selected]
            )
        out = io.BytesIO()
        wb.save(out)
        return (
            out.getvalue(),
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "xlsx",
        )

    raise ValueError(f"Unsupported export format '{fmt}'. Choose csv, xlsx, or json.")


def build_html_report(
    dataset_name: str,
    version_no: int,
    profile: dict[str, Any],
    issues: list[dict[str, Any]],
    history: list[dict[str, Any]],
) -> bytes:
    """Generate a self-contained, XSS-safe printable HTML Data Quality Report."""
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    esc = html.escape

    col_rows = "\n".join(
        f"<tr><td><strong>{esc(str(c['name']))}</strong></td>"
        f"<td>{esc(str(c['declared_type']))}</td>"
        f"<td>{c['completeness_pct']}%</td>"
        f"<td>{c['missing_total']}</td>"
        f"<td>{c['distinct_count']}</td></tr>"
        for c in profile.get("columns", [])
    )

    issue_rows = "\n".join(
        f"<tr><td><span class='badge badge-{esc(i['severity'])}'>{esc(i['rule'])}</span></td>"
        f"<td>{esc(str(i['column']))}</td>"
        f"<td>{i['count']}</td>"
        f"<td>{esc(str(i['summary']))}</td>"
        f"<td>{esc(str(i['method']))}</td></tr>"
        for i in issues
    ) or "<tr><td colspan='5'>No data quality issues detected.</td></tr>"

    hist_rows = "\n".join(
        f"<tr><td>v{h.get('version_no', '')}</td>"
        f"<td>{esc(str(h.get('op_name', '')))}</td>"
        f"<td>{h.get('rows_before', '')} → {h.get('rows_after', '')}</td>"
        f"<td>{h.get('rows_affected', '')}</td>"
        f"<td>{esc(str(h.get('actor_type', 'user')))}</td></tr>"
        for h in history
    ) or "<tr><td colspan='5'>Original imported dataset (no transformations yet).</td></tr>"

    doc = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>SheetPilot Quality Report — {esc(dataset_name)}</title>
<style>
  body {{ font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; max-width: 960px; margin: 40px auto; padding: 0 24px; line-height: 1.5; }}
  h1 {{ font-size: 26px; margin-bottom: 4px; }}
  .meta {{ color: #64748b; font-size: 13px; margin-bottom: 24px; }}
  .kpis {{ display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 28px; }}
  .kpi {{ border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px; background: #f8fafc; }}
  .kpi-label {{ font-size: 12px; color: #64748b; text-transform: uppercase; letter-spacing: .04em; }}
  .kpi-value {{ font-size: 24px; font-weight: 700; margin-top: 4px; font-variant-numeric: tabular-nums; }}
  h2 {{ font-size: 17px; margin: 28px 0 10px; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 13px; }}
  th, td {{ text-align: left; padding: 8px 10px; border-bottom: 1px solid #e2e8f0; vertical-align: top; }}
  th {{ background: #f8fafc; color: #475569; font-weight: 600; }}
  .badge {{ display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 11px; font-weight: 600; }}
  .badge-high {{ background: #fee2e2; color: #991b1b; }}
  .badge-warning {{ background: #fef3c7; color: #92400e; }}
  .badge-info {{ background: #e0f2fe; color: #075985; }}
  footer {{ margin-top: 40px; font-size: 12px; color: #94a3b8; border-top: 1px solid #e2e8f0; padding-top: 12px; }}
</style>
</head>
<body>
  <h1>SheetPilot Quality Report</h1>
  <div class="meta">Dataset: <strong>{esc(dataset_name)}</strong> · Version v{version_no} · Generated {esc(ts)}</div>
  <div class="kpis">
    <div class="kpi"><div class="kpi-label">Rows</div><div class="kpi-value">{profile.get('row_count', 0):,}</div></div>
    <div class="kpi"><div class="kpi-label">Columns</div><div class="kpi-value">{profile.get('col_count', 0)}</div></div>
    <div class="kpi"><div class="kpi-label">Completeness</div><div class="kpi-value">{profile.get('completeness_pct', 0)}%</div></div>
    <div class="kpi"><div class="kpi-label">Issues Found</div><div class="kpi-value">{len(issues)}</div></div>
  </div>
  <h2>Column Profile</h2>
  <table><thead><tr><th>Column</th><th>Type</th><th>Completeness</th><th>Missing</th><th>Distinct</th></tr></thead><tbody>{col_rows}</tbody></table>
  <h2>Detected Data-Quality Issues</h2>
  <table><thead><tr><th>Rule</th><th>Column</th><th>Count</th><th>Summary</th><th>Method</th></tr></thead><tbody>{issue_rows}</tbody></table>
  <h2>Transformation Audit Trail</h2>
  <table><thead><tr><th>Version</th><th>Operation</th><th>Rows</th><th>Affected</th><th>Actor</th></tr></thead><tbody>{hist_rows}</tbody></table>
  <footer>Generated deterministically by SheetPilot. Detection never alters source data; every version is immutable and reversible.</footer>
</body>
</html>"""
    return doc.encode("utf-8")

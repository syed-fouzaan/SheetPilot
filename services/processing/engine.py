"""Reference DuckDB execution engine (TRD §5.4, §6, §7.4, §7.5).

Handles:
- Plan preview + staged result materialization (single semantics source)
- Windowed row reads (pagination, sort, search)
- Dataset/version comparison by key columns with uniqueness warnings
- Dataset join/merge with key-duplication row-multiplication warnings
- Analysis Studio (descriptive stats, group-by, correlation, histogram, box plot)
- Read-only SQL Query panel with strict single-SELECT guardrails
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any

import duckdb
import pyarrow as pa

from .renderer import ROW_ID_COL, quote_ident, render_operation_sql, sql_lit

FORBIDDEN_SQL_RE = re.compile(
    r"\b(insert|update|delete|drop|alter|create|replace|truncate|attach|detach|copy|export|import|load|install|pragma|call|read_csv|read_parquet|read_json|httpfs)\b",
    re.IGNORECASE,
)


def _json_safe(val: Any) -> Any:
    if isinstance(val, float):
        if math.isnan(val) or math.isinf(val):
            return None
        return round(val, 8)
    if hasattr(val, "isoformat"):
        return val.isoformat()
    return val


@dataclass
class PreviewResult:
    output_table: pa.Table
    rows_before: int
    rows_after: int
    rows_affected: int
    cols_before: int
    cols_after: int
    columns_added: list[str]
    columns_removed: list[str]
    destructive: bool
    warnings: list[str]
    sample_before: list[dict[str, Any]]
    sample_after: list[dict[str, Any]]
    step_summaries: list[dict[str, Any]]

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "rows_before": self.rows_before,
            "rows_after": self.rows_after,
            "rows_affected": self.rows_affected,
            "cols_before": self.cols_before,
            "cols_after": self.cols_after,
            "columns_added": self.columns_added,
            "columns_removed": self.columns_removed,
            "destructive": self.destructive,
            "warnings": self.warnings,
            "sample_before": self.sample_before,
            "sample_after": self.sample_after,
            "step_summaries": self.step_summaries,
        }


def execute_plan_preview(
    input_table: pa.Table,
    operations: list[dict[str, Any]],
    memory_limit: str = "512MB",
) -> PreviewResult:
    """Execute one or more Operation Spec steps sequentially on DuckDB in memory.

    Returns both the exact output PyArrow Table (which commit promotes verbatim
    so preview/execution divergence is impossible) and a structured preview summary.
    """
    if not operations:
        raise ValueError("Plan must contain at least one operation.")

    con = duckdb.connect(":memory:")
    try:
        con.execute(f"SET memory_limit = {sql_lit(memory_limit)}")
        con.register("__sp_step_0", input_table)
        current_tbl = "__sp_step_0"
        initial_cols = [c for c in input_table.column_names if c != ROW_ID_COL]
        current_cols = list(initial_cols)
        rows_before = input_table.num_rows
        any_destructive = False
        warnings: list[str] = []
        step_summaries: list[dict[str, Any]] = []

        for idx, op in enumerate(operations, start=1):
            op_name = op.get("operation", "")
            params = op.get("params", {})
            rendered = render_operation_sql(current_tbl, current_cols, op_name, params)
            step_before = int(con.execute(f"SELECT COUNT(*) FROM {quote_ident(current_tbl)}").fetchone()[0])  # type: ignore[index]
            next_tbl = f"__sp_step_{idx}"
            con.execute(f"CREATE TEMP TABLE {quote_ident(next_tbl)} AS {rendered.sql}")
            step_after = int(con.execute(f"SELECT COUNT(*) FROM {quote_ident(next_tbl)}").fetchone()[0])  # type: ignore[index]
            current_tbl = next_tbl
            current_cols = rendered.output_columns
            if rendered.destructive:
                any_destructive = True
            if step_before > 0 and step_after == 0:
                warnings.append(f"Step {idx} ({op_name}) removed all rows from the dataset.")
            step_summaries.append(
                {
                    "step": idx,
                    "operation": op_name,
                    "summary": rendered.summary_hint,
                    "destructive": rendered.destructive,
                    "rows_before": step_before,
                    "rows_after": step_after,
                }
            )

        out_table: pa.Table = con.execute(f"SELECT * FROM {quote_ident(current_tbl)}").to_arrow_table()
        rows_after = out_table.num_rows
        cols_added = [c for c in current_cols if c not in initial_cols]
        cols_removed = [c for c in initial_cols if c not in current_cols]

        # Compute exact rows affected using __row_id comparison where possible
        before_rows_map: dict[int, dict[str, Any]] = {}
        for r in input_table.to_pylist():
            rid = int(r[ROW_ID_COL])
            before_rows_map[rid] = {k: v for k, v in r.items() if k != ROW_ID_COL}

        after_rows_map: dict[int, dict[str, Any]] = {}
        for r in out_table.to_pylist():
            rid = int(r[ROW_ID_COL])
            after_rows_map[rid] = {k: v for k, v in r.items() if k != ROW_ID_COL}

        affected = 0
        for rid, b_row in before_rows_map.items():
            if rid not in after_rows_map:
                affected += 1
            elif after_rows_map[rid] != b_row:
                affected += 1
        for rid in after_rows_map:
            if rid not in before_rows_map:
                affected += 1

        if any_destructive and rows_after < rows_before:
            warnings.append(
                f"This plan will remove {rows_before - rows_after:,} row(s) in the new version. Original version remains recoverable via Undo."
            )

        sample_before = [
            {k: _json_safe(v) for k, v in r.items() if k != ROW_ID_COL}
            for r in input_table.slice(0, 15).to_pylist()
        ]
        sample_after = [
            {k: _json_safe(v) for k, v in r.items() if k != ROW_ID_COL}
            for r in out_table.slice(0, 15).to_pylist()
        ]

        return PreviewResult(
            output_table=out_table,
            rows_before=rows_before,
            rows_after=rows_after,
            rows_affected=affected,
            cols_before=len(initial_cols),
            cols_after=len(current_cols),
            columns_added=cols_added,
            columns_removed=cols_removed,
            destructive=any_destructive,
            warnings=warnings,
            sample_before=sample_before,
            sample_after=sample_after,
            step_summaries=step_summaries,
        )
    finally:
        con.close()


def read_table_window(
    table: pa.Table,
    offset: int = 0,
    limit: int = 100,
    sort_by: str | None = None,
    sort_dir: str = "asc",
    search: str | None = None,
) -> dict[str, Any]:
    """Return a bounded, sorted, searched window of rows (never returns full huge tables)."""
    limit = max(1, min(limit, 1000))
    offset = max(0, offset)
    user_cols = [c for c in table.column_names if c != ROW_ID_COL]

    con = duckdb.connect(":memory:")
    try:
        con.register("__sp_tbl", table)
        where_sql = ""
        if search and search.strip():
            term = sql_lit(search.strip())
            clauses = [f"LOWER(COALESCE(CAST({quote_ident(c)} AS VARCHAR), '')) LIKE '%' || LOWER({term}) || '%'" for c in user_cols]
            where_sql = " WHERE " + " OR ".join(clauses)

        total_filtered = int(con.execute(f"SELECT COUNT(*) FROM __sp_tbl{where_sql}").fetchone()[0])  # type: ignore[index]

        order_sql = f"ORDER BY {ROW_ID_COL} ASC"
        if sort_by and sort_by in user_cols:
            direction = "DESC" if sort_dir.lower() == "desc" else "ASC"
            order_sql = f"ORDER BY {quote_ident(sort_by)} {direction} NULLS LAST, {ROW_ID_COL} ASC"

        select_cols = [ROW_ID_COL] + [quote_ident(c) for c in user_cols]
        res = con.execute(
            f"SELECT {', '.join(select_cols)} FROM __sp_tbl{where_sql} {order_sql} LIMIT {limit} OFFSET {offset}"
        ).to_arrow_table()
        rows = [{k: _json_safe(v) for k, v in r.items()} for r in res.to_pylist()]
        return {
            "columns": user_cols,
            "rows": rows,
            "total_rows": table.num_rows,
            "filtered_rows": total_filtered,
            "offset": offset,
            "limit": limit,
        }
    finally:
        con.close()


def compare_tables(
    left: pa.Table,
    right: pa.Table,
    key_columns: list[str],
    max_samples: int = 200,
) -> dict[str, Any]:
    """Compare two datasets/versions by explicit key columns."""
    if not key_columns:
        raise ValueError("Select at least one key column for comparison.")
    left_cols = [c for c in left.column_names if c != ROW_ID_COL]
    right_cols = [c for c in right.column_names if c != ROW_ID_COL]
    for k in key_columns:
        if k not in left_cols or k not in right_cols:
            raise ValueError(f"Key column '{k}' must exist in both datasets.")

    warnings: list[str] = []

    def index_by_key(tbl: pa.Table, label: str) -> tuple[dict[tuple[str, ...], dict[str, Any]], int]:
        out: dict[tuple[str, ...], dict[str, Any]] = {}
        dups = 0
        for row in tbl.to_pylist():
            key = tuple("" if row.get(k) is None else str(row.get(k)).strip() for k in key_columns)
            if key in out:
                dups += 1
            out[key] = {c: _json_safe(v) for c, v in row.items() if c != ROW_ID_COL}
        if dups > 0:
            warnings.append(f"{label} dataset has {dups} duplicate key row(s); comparison uses the last occurrence per key.")
        return out, dups

    left_idx, left_dups = index_by_key(left, "Left")
    right_idx, right_dups = index_by_key(right, "Right")
    shared_cols = [c for c in left_cols if c in right_cols and c not in key_columns]

    added: list[dict[str, Any]] = []
    removed: list[dict[str, Any]] = []
    changed: list[dict[str, Any]] = []
    column_change_counts: dict[str, int] = {c: 0 for c in shared_cols}

    for k, r_row in right_idx.items():
        if k not in left_idx:
            added.append(r_row)
        else:
            l_row = left_idx[k]
            diffs: dict[str, dict[str, Any]] = {}
            for c in shared_cols:
                lv, rv = l_row.get(c), r_row.get(c)
                if str("" if lv is None else lv) != str("" if rv is None else rv):
                    diffs[c] = {"before": lv, "after": rv}
                    column_change_counts[c] += 1
            if diffs:
                changed.append(
                    {
                        "key": {kc: k[i] for i, kc in enumerate(key_columns)},
                        "changes": diffs,
                    }
                )

    for k, l_row in left_idx.items():
        if k not in right_idx:
            removed.append(l_row)

    return {
        "key_columns": key_columns,
        "left_rows": left.num_rows,
        "right_rows": right.num_rows,
        "left_duplicate_keys": left_dups,
        "right_duplicate_keys": right_dups,
        "added_count": len(added),
        "removed_count": len(removed),
        "changed_count": len(changed),
        "unchanged_count": len(left_idx) - len(removed) - len(changed),
        "column_change_counts": {k: v for k, v in column_change_counts.items() if v > 0},
        "warnings": warnings,
        "added_sample": added[:max_samples],
        "removed_sample": removed[:max_samples],
        "changed_sample": changed[:max_samples],
    }


def join_tables(
    left: pa.Table,
    right: pa.Table,
    left_key: str,
    right_key: str,
    join_type: str = "left",
    suffix: str = "_right",
) -> tuple[pa.Table, dict[str, Any]]:
    """Join two datasets with duplicate-key row multiplication diagnostics."""
    valid_types = {"inner", "left", "right", "full"}
    jt = join_type.lower()
    if jt not in valid_types:
        raise ValueError(f"Unsupported join_type '{join_type}'. Use inner, left, right, or full.")
    l_cols = [c for c in left.column_names if c != ROW_ID_COL]
    r_cols = [c for c in right.column_names if c != ROW_ID_COL]
    if left_key not in l_cols:
        raise ValueError(f"Left key '{left_key}' not found.")
    if right_key not in r_cols:
        raise ValueError(f"Right key '{right_key}' not found.")

    con = duckdb.connect(":memory:")
    try:
        con.register("__sp_l", left)
        con.register("__sp_r", right)
        l_dups = int(con.execute(f"SELECT COUNT(*) - COUNT(DISTINCT CAST({quote_ident(left_key)} AS VARCHAR)) FROM __sp_l").fetchone()[0])  # type: ignore[index]
        r_dups = int(con.execute(f"SELECT COUNT(*) - COUNT(DISTINCT CAST({quote_ident(right_key)} AS VARCHAR)) FROM __sp_r").fetchone()[0])  # type: ignore[index]

        warnings: list[str] = []
        if l_dups > 0 or r_dups > 0:
            warnings.append(
                f"Duplicate join keys detected (left: {l_dups}, right: {r_dups}). Row multiplication may occur."
            )

        select_parts = [f"l.{quote_ident(c)} AS {quote_ident(c)}" for c in l_cols]
        out_cols = list(l_cols)
        for c in r_cols:
            if c == right_key and right_key == left_key:
                continue
            target = c if c not in out_cols else f"{c}{suffix}"
            out_cols.append(target)
            select_parts.append(f"r.{quote_ident(c)} AS {quote_ident(target)}")

        join_sql = jt.upper() + (" OUTER" if jt == "full" else "")
        raw_res = con.execute(
            f"SELECT ROW_NUMBER() OVER () AS {ROW_ID_COL}, {', '.join(select_parts)} "
            f"FROM __sp_l l {join_sql} JOIN __sp_r r "
            f"ON TRIM(CAST(l.{quote_ident(left_key)} AS VARCHAR)) = TRIM(CAST(r.{quote_ident(right_key)} AS VARCHAR))"
        ).to_arrow_table()
        return raw_res, {
            "join_type": jt,
            "left_rows": left.num_rows,
            "right_rows": right.num_rows,
            "result_rows": raw_res.num_rows,
            "left_duplicate_keys": l_dups,
            "right_duplicate_keys": r_dups,
            "warnings": warnings,
            "columns": out_cols,
        }
    finally:
        con.close()


def analyze_dataset(table: pa.Table, analysis: dict[str, Any]) -> dict[str, Any]:
    """Run deterministic spec-defined analyses (PRD v2.0 §7.5)."""
    kind = analysis.get("kind", "group_by")
    user_cols = [c for c in table.column_names if c != ROW_ID_COL]

    con = duckdb.connect(":memory:")
    try:
        con.register("__sp_tbl", table)

        if kind == "group_by":
            group_col = analysis.get("group_by")
            metric_col = analysis.get("metric")
            agg = str(analysis.get("agg", "count")).lower()
            limit = max(1, min(int(analysis.get("limit", 50)), 200))
            if not group_col or group_col not in user_cols:
                raise ValueError(f"Column '{group_col}' not found.")
            if agg != "count" and (not metric_col or metric_col not in user_cols):
                raise ValueError(f"Metric column '{metric_col}' not found.")
            agg_sql = {
                "count": "COUNT(*)",
                "sum": f"SUM(TRY_CAST({quote_ident(metric_col)} AS DOUBLE))" if metric_col else "COUNT(*)",
                "avg": f"AVG(TRY_CAST({quote_ident(metric_col)} AS DOUBLE))" if metric_col else "COUNT(*)",
                "min": f"MIN(TRY_CAST({quote_ident(metric_col)} AS DOUBLE))" if metric_col else "COUNT(*)",
                "max": f"MAX(TRY_CAST({quote_ident(metric_col)} AS DOUBLE))" if metric_col else "COUNT(*)",
                "median": f"MEDIAN(TRY_CAST({quote_ident(metric_col)} AS DOUBLE))" if metric_col else "COUNT(*)",
            }.get(agg)
            if not agg_sql:
                raise ValueError(f"Unsupported aggregation '{agg}'.")
            rows = con.execute(
                f"SELECT COALESCE(CAST({quote_ident(group_col)} AS VARCHAR), '(null)') AS label, {agg_sql} AS value "
                f"FROM __sp_tbl GROUP BY 1 ORDER BY value DESC NULLS LAST, label ASC LIMIT {limit}"
            ).fetchall()
            return {
                "kind": "group_by",
                "group_by": group_col,
                "metric": metric_col,
                "agg": agg,
                "series": [{"label": str(r[0]), "value": _json_safe(r[1]) or 0} for r in rows],
            }

        if kind == "histogram":
            col = analysis.get("column")
            bins = max(3, min(int(analysis.get("bins", 10)), 40))
            if not col or col not in user_cols:
                raise ValueError(f"Column '{col}' not found.")
            raw_vals = con.execute(
                f"SELECT TRY_CAST({quote_ident(col)} AS DOUBLE) FROM __sp_tbl WHERE TRY_CAST({quote_ident(col)} AS DOUBLE) IS NOT NULL"
            ).fetchall()
            nums = [float(r[0]) for r in raw_vals if r[0] is not None and math.isfinite(float(r[0]))]
            if not nums:
                return {"kind": "histogram", "column": col, "bins": []}
            lo, hi = min(nums), max(nums)
            if lo == hi:
                return {"kind": "histogram", "column": col, "bins": [{"range": f"{lo}", "count": len(nums)}]}
            step = (hi - lo) / bins
            counts = [0] * bins
            for v in nums:
                idx = min(bins - 1, int((v - lo) / step))
                counts[idx] += 1
            return {
                "kind": "histogram",
                "column": col,
                "bins": [
                    {"range": f"{round(lo + i * step, 1)}–{round(lo + (i + 1) * step, 1)}", "count": counts[i]}
                    for i in range(bins)
                ],
            }

        if kind == "correlation":
            cols = analysis.get("columns") or user_cols
            numeric_cols: list[str] = []
            for c in cols:
                if c not in user_cols:
                    continue
                cnt = int(con.execute(f"SELECT COUNT(TRY_CAST({quote_ident(c)} AS DOUBLE)) FROM __sp_tbl").fetchone()[0])  # type: ignore[index]
                if cnt >= 2:
                    numeric_cols.append(c)
            matrix: list[dict[str, Any]] = []
            for i, c1 in enumerate(numeric_cols):
                for c2 in numeric_cols[i:]:
                    row = con.execute(
                        f"SELECT CORR(TRY_CAST({quote_ident(c1)} AS DOUBLE), TRY_CAST({quote_ident(c2)} AS DOUBLE)) FROM __sp_tbl"
                    ).fetchone()
                    val = _json_safe(row[0]) if row else None
                    matrix.append({"x": c1, "y": c2, "r": val})
            return {"kind": "correlation", "columns": numeric_cols, "pairs": matrix}

        if kind == "box_plot":
            col = analysis.get("column")
            if not col or col not in user_cols:
                raise ValueError(f"Column '{col}' not found.")
            row = con.execute(
                f"SELECT MIN(v), QUANTILE_CONT(v, 0.25), MEDIAN(v), QUANTILE_CONT(v, 0.75), MAX(v), AVG(v), COUNT(v) "
                f"FROM (SELECT TRY_CAST({quote_ident(col)} AS DOUBLE) AS v FROM __sp_tbl) WHERE v IS NOT NULL"
            ).fetchone()
            if not row or row[6] == 0:
                return {"kind": "box_plot", "column": col, "stats": None}
            return {
                "kind": "box_plot",
                "column": col,
                "stats": {
                    "min": _json_safe(row[0]),
                    "q1": _json_safe(row[1]),
                    "median": _json_safe(row[2]),
                    "q3": _json_safe(row[3]),
                    "max": _json_safe(row[4]),
                    "mean": _json_safe(row[5]),
                    "count": int(row[6]),
                },
            }

        if kind == "frequency":
            col = analysis.get("column")
            limit = max(1, min(int(analysis.get("limit", 20)), 100))
            if not col or col not in user_cols:
                raise ValueError(f"Column '{col}' not found.")
            rows = con.execute(
                f"SELECT COALESCE(CAST({quote_ident(col)} AS VARCHAR), '(null)') AS val, COUNT(*) AS cnt "
                f"FROM __sp_tbl GROUP BY 1 ORDER BY cnt DESC, val ASC LIMIT {limit}"
            ).fetchall()
            return {
                "kind": "frequency",
                "column": col,
                "items": [{"value": str(r[0]), "count": int(r[1])} for r in rows],
            }

        raise ValueError(f"Unsupported analysis kind '{kind}'.")
    finally:
        con.close()


def execute_readonly_query(table: pa.Table, sql: str, row_limit: int = 500) -> dict[str, Any]:
    """Execute a strict read-only single SELECT query against table alias `dataset`."""
    cleaned = sql.strip().rstrip(";").strip()
    if not cleaned:
        raise ValueError("Query cannot be empty.")
    if ";" in cleaned:
        raise ValueError("Only a single SELECT statement is allowed.")
    if not re.match(r"^(select|with)\b", cleaned, re.IGNORECASE):
        raise ValueError("Query panel is strictly read-only: only SELECT / WITH statements are allowed.")
    if FORBIDDEN_SQL_RE.search(cleaned):
        raise ValueError("Query contains disallowed keywords (write, DDL, or file-access statements are blocked).")

    row_limit = max(1, min(row_limit, 1000))
    user_cols = [c for c in table.column_names if c != ROW_ID_COL]

    con = duckdb.connect(":memory:")
    try:
        con.execute("SET memory_limit = '256MB'")
        con.execute("SET enable_external_access = false")
        con.register("dataset", table.select(user_cols))
        wrapped = f"SELECT * FROM ({cleaned}) AS __sp_q LIMIT {row_limit}"
        res = con.execute(wrapped).to_arrow_table()
        rows = [{k: _json_safe(v) for k, v in r.items()} for r in res.to_pylist()]
        return {
            "columns": list(res.column_names),
            "rows": rows,
            "row_count": len(rows),
            "truncated": len(rows) >= row_limit,
        }
    except duckdb.Error as exc:
        raise ValueError(f"SQL error: {exc}") from exc
    finally:
        con.close()

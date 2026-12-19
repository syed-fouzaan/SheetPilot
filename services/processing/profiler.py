"""Data Profiler & Quality Rule Catalog (PRD v2.0 §7.2, §8; TRD §6.5).

Detection NEVER mutates data. Every finding reports:
- rule code (MISSING, DUP_EXACT, DUP_KEY, TYPE_MIX, DATE_AMBIG, OUTLIER,
             CATEGORY_VARIANTS, EMAIL_INVALID, PHONE_INVALID, WHITESPACE)
- affected column(s), exact count, detection method shown to user
- capped row references (__row_id) and suggested operation (NOT auto-applied)
"""

from __future__ import annotations

import math
import re
from collections import Counter, defaultdict
from typing import Any

import duckdb
import pyarrow as pa

from .renderer import EMAIL_REGEX, ROW_ID_COL, quote_ident

SENTINEL_SET = {"n/a", "na", "-", "--", "null", "none", "nil", "undefined"}
EMAIL_RE = re.compile(EMAIL_REGEX)
PHONE_COL_RE = re.compile(r"(phone|mobile|tel|contact)", re.IGNORECASE)
EMAIL_COL_RE = re.compile(r"(email|e_mail|mail)", re.IGNORECASE)
DATE_SLASH_RE = re.compile(r"^(\d{1,2})/(\d{1,2})/(\d{4})$")
INT_OR_FLOAT_RE = re.compile(r"^[+-]?(\d+(\.\d+)?|\.\d+)$")
MAX_REF_ROWS = 25


def _arrow_type_label(arrow_type: pa.DataType) -> str:
    if pa.types.is_integer(arrow_type):
        return "int64"
    if pa.types.is_floating(arrow_type):
        return "float64"
    if pa.types.is_boolean(arrow_type):
        return "boolean"
    if pa.types.is_date(arrow_type) or pa.types.is_timestamp(arrow_type):
        return "date"
    return "string"


def _numeric_stats(values: list[float]) -> dict[str, float | None]:
    if not values:
        return {"min": None, "max": None, "mean": None, "median": None, "std": None, "q1": None, "q3": None}
    s = sorted(values)
    n = len(s)

    def quantile(p: float) -> float:
        pos = p * (n - 1)
        lo = int(math.floor(pos))
        hi = int(math.ceil(pos))
        if lo == hi:
            return s[lo]
        return s[lo] + (s[hi] - s[lo]) * (pos - lo)

    mean = sum(s) / n
    var = sum((x - mean) ** 2 for x in s) / n
    return {
        "min": round(s[0], 6),
        "max": round(s[-1], 6),
        "mean": round(mean, 6),
        "median": round(quantile(0.5), 6),
        "std": round(math.sqrt(var), 6),
        "q1": round(quantile(0.25), 6),
        "q3": round(quantile(0.75), 6),
    }


def build_profile_and_issues(
    table: pa.Table,
    declared_schema: list[dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Compute DatasetProfile + Data Quality Findings from a PyArrow Table."""
    n_rows = table.num_rows
    user_cols = [c for c in table.column_names if c != ROW_ID_COL]
    row_ids: list[int] = (
        table[ROW_ID_COL].to_pylist()
        if ROW_ID_COL in table.column_names
        else list(range(1, n_rows + 1))
    )

    schema_map = {s["name"]: s for s in (declared_schema or [])}
    col_profiles: list[dict[str, Any]] = []
    issues: list[dict[str, Any]] = []

    total_cells = max(n_rows * len(user_cols), 1)
    total_missing_cells = 0

    for col in user_cols:
        arr = table[col]
        vals = arr.to_pylist()
        storage_type = _arrow_type_label(arr.type)
        meta = schema_map.get(col, {})
        inferred_type = meta.get("inferred_type", storage_type)
        declared_type = meta.get("declared_type", storage_type)

        null_count = 0
        empty_count = 0
        whitespace_only_count = 0
        sentinel_count = 0
        whitespace_pad_rows: list[int] = []
        missing_rows: list[int] = []
        non_missing_strs: list[str] = []
        numeric_vals: list[float] = []
        type_buckets: Counter[str] = Counter()
        date_slash_ambig_rows: list[int] = []
        date_formats_seen: Counter[str] = Counter()
        invalid_email_rows: list[int] = []
        invalid_phone_rows: list[int] = []

        for r_idx, raw in enumerate(vals):
            rid = row_ids[r_idx]
            if raw is None:
                null_count += 1
                if len(missing_rows) < MAX_REF_ROWS:
                    missing_rows.append(rid)
                continue
            if isinstance(raw, bool):
                s = "true" if raw else "false"
                type_buckets["boolean"] += 1
                non_missing_strs.append(s)
                continue
            if isinstance(raw, (int, float)):
                if isinstance(raw, float) and (math.isnan(raw) or math.isinf(raw)):
                    null_count += 1
                    if len(missing_rows) < MAX_REF_ROWS:
                        missing_rows.append(rid)
                    continue
                numeric_vals.append(float(raw))
                type_buckets["number"] += 1
                non_missing_strs.append(str(raw))
                continue

            s = str(raw)
            if s == "":
                empty_count += 1
                if len(missing_rows) < MAX_REF_ROWS:
                    missing_rows.append(rid)
                continue
            stripped = s.strip()
            if stripped == "":
                whitespace_only_count += 1
                if len(missing_rows) < MAX_REF_ROWS:
                    missing_rows.append(rid)
                continue
            if stripped.lower() in SENTINEL_SET:
                sentinel_count += 1
                if len(missing_rows) < MAX_REF_ROWS:
                    missing_rows.append(rid)
                continue

            if s != stripped or "  " in s:
                if len(whitespace_pad_rows) < MAX_REF_ROWS:
                    whitespace_pad_rows.append(rid)

            non_missing_strs.append(s)

            if INT_OR_FLOAT_RE.match(stripped):
                try:
                    numeric_vals.append(float(stripped))
                    type_buckets["number"] += 1
                except ValueError:
                    type_buckets["text"] += 1
            elif re.match(r"^\d{4}-\d{2}-\d{2}$", stripped):
                date_formats_seen["YYYY-MM-DD"] += 1
                type_buckets["date"] += 1
            elif DATE_SLASH_RE.match(stripped):
                m = DATE_SLASH_RE.match(stripped)
                assert m is not None
                a, b = int(m.group(1)), int(m.group(2))
                if a <= 12 and b <= 12 and a != b:
                    if len(date_slash_ambig_rows) < MAX_REF_ROWS:
                        date_slash_ambig_rows.append(rid)
                    date_formats_seen["DD/MM or MM/DD (ambiguous)"] += 1
                elif a > 12:
                    date_formats_seen["DD/MM/YYYY"] += 1
                else:
                    date_formats_seen["MM/DD/YYYY"] += 1
                type_buckets["date"] += 1
            elif re.match(r"^\d{1,2}-\d{1,2}-\d{4}$", stripped):
                date_formats_seen["DD-MM-YYYY"] += 1
                type_buckets["date"] += 1
            else:
                type_buckets["text"] += 1

            if EMAIL_COL_RE.search(col) and not EMAIL_RE.match(stripped):
                if len(invalid_email_rows) < MAX_REF_ROWS:
                    invalid_email_rows.append(rid)
            if PHONE_COL_RE.search(col):
                digits = re.sub(r"\D+", "", stripped)
                if len(digits) < 7 or len(digits) > 15:
                    if len(invalid_phone_rows) < MAX_REF_ROWS:
                        invalid_phone_rows.append(rid)

        missing_total = null_count + empty_count + whitespace_only_count + sentinel_count
        total_missing_cells += missing_total
        completeness = round(((n_rows - missing_total) / n_rows) * 100.0, 2) if n_rows > 0 else 100.0
        counts = Counter(non_missing_strs)
        distinct_count = len(counts)
        top_values = [{"value": k, "count": v} for k, v in counts.most_common(8)]

        lengths = [len(s) for s in non_missing_strs]
        text_stats = (
            {"min_length": min(lengths), "max_length": max(lengths), "avg_length": round(sum(lengths) / len(lengths), 2)}
            if lengths
            else None
        )
        num_stats = _numeric_stats(numeric_vals) if (storage_type in ("int64", "float64") or (numeric_vals and len(numeric_vals) >= len(non_missing_strs) * 0.6)) else None

        col_profiles.append(
            {
                "name": col,
                "storage_type": storage_type,
                "inferred_type": inferred_type,
                "declared_type": declared_type,
                "confidence": meta.get("confidence", 1.0),
                "total_rows": n_rows,
                "null_count": null_count,
                "empty_count": empty_count,
                "whitespace_only_count": whitespace_only_count,
                "sentinel_count": sentinel_count,
                "missing_total": missing_total,
                "completeness_pct": completeness,
                "distinct_count": distinct_count,
                "duplicate_values_count": max(0, len(non_missing_strs) - distinct_count),
                "numeric_stats": num_stats,
                "text_stats": text_stats,
                "date_formats": dict(date_formats_seen),
                "top_values": top_values,
            }
        )

        # ---- Quality rule findings (NEVER auto-fixed) ----
        if missing_total > 0:
            parts = []
            if null_count:
                parts.append(f"{null_count} null")
            if empty_count:
                parts.append(f"{empty_count} empty")
            if whitespace_only_count:
                parts.append(f"{whitespace_only_count} whitespace-only")
            if sentinel_count:
                parts.append(f"{sentinel_count} sentinel (N/A, -)")
            issues.append(
                {
                    "id": f"missing:{col}",
                    "rule": "MISSING",
                    "severity": "warning" if completeness >= 80 else "high",
                    "column": col,
                    "count": missing_total,
                    "summary": f"{missing_total} missing value(s) in '{col}' ({', '.join(parts)}).",
                    "method": "Exact cell inspection separating NULL, empty string, whitespace-only, and sentinel tokens.",
                    "row_refs": missing_rows,
                    "suggested_operation": "handle_missing",
                    "suggested_params": {"columns": [col], "strategy": "flag", "treat_empty_as_missing": True, "treat_sentinels_as_missing": sentinel_count > 0},
                }
            )

        if whitespace_pad_rows:
            total_ws = sum(
                1 for v in non_missing_strs if (v != v.strip() or "  " in v)
            )
            issues.append(
                {
                    "id": f"whitespace:{col}",
                    "rule": "WHITESPACE",
                    "severity": "info",
                    "column": col,
                    "count": total_ws,
                    "summary": f"{total_ws} value(s) in '{col}' have leading, trailing, or double spaces.",
                    "method": "Trim & repeated-whitespace check.",
                    "row_refs": whitespace_pad_rows,
                    "suggested_operation": "normalize_text",
                    "suggested_params": {"columns": [col], "trim": True, "collapse_spaces": True, "case": "unchanged"},
                }
            )

        if len(type_buckets) > 1 and storage_type == "string":
            issues.append(
                {
                    "id": f"type_mix:{col}",
                    "rule": "TYPE_MIX",
                    "severity": "warning",
                    "column": col,
                    "count": sum(type_buckets.values()) - type_buckets.most_common(1)[0][1],
                    "summary": f"Mixed data types in '{col}': {dict(type_buckets)}.",
                    "method": "Per-cell regex & numeric parse distribution.",
                    "row_refs": [],
                    "suggested_operation": "validate_numeric" if "number" in type_buckets else "normalize_dates",
                    "suggested_params": {"columns": [col]} if "number" in type_buckets else {"columns": [col], "source_formats": ["%Y-%m-%d", "%d/%m/%Y", "%m/%d/%Y"], "target_format": "%Y-%m-%d", "on_error": "flag"},
                }
            )

        if len(date_formats_seen) > 1 or date_slash_ambig_rows:
            issues.append(
                {
                    "id": f"date_ambig:{col}",
                    "rule": "DATE_AMBIG",
                    "severity": "warning",
                    "column": col,
                    "count": len(date_slash_ambig_rows) or sum(date_formats_seen.values()),
                    "summary": f"Inconsistent or ambiguous date formats in '{col}': {dict(date_formats_seen)}.",
                    "method": "Format pattern classifier + DD/MM vs MM/DD ambiguity test (both parts <= 12).",
                    "row_refs": date_slash_ambig_rows,
                    "suggested_operation": "normalize_dates",
                    "suggested_params": {"columns": [col], "source_formats": ["%Y-%m-%d", "%d/%m/%Y", "%m/%d/%Y"], "target_format": "%Y-%m-%d", "on_error": "flag"},
                }
            )

        if invalid_email_rows:
            issues.append(
                {
                    "id": f"email_invalid:{col}",
                    "rule": "EMAIL_INVALID",
                    "severity": "high",
                    "column": col,
                    "count": len(invalid_email_rows),
                    "summary": f"{len(invalid_email_rows)} malformed email address(es) in '{col}'.",
                    "method": f"Pattern match: {EMAIL_REGEX}",
                    "row_refs": invalid_email_rows,
                    "suggested_operation": "validate_email",
                    "suggested_params": {"column": col, "allow_null": True},
                }
            )

        if invalid_phone_rows:
            issues.append(
                {
                    "id": f"phone_invalid:{col}",
                    "rule": "PHONE_INVALID",
                    "severity": "warning",
                    "column": col,
                    "count": len(invalid_phone_rows),
                    "summary": f"{len(invalid_phone_rows)} phone value(s) in '{col}' outside 7–15 digit range.",
                    "method": "Digit-count validation after stripping punctuation.",
                    "row_refs": invalid_phone_rows,
                    "suggested_operation": "normalize_phone",
                    "suggested_params": {"column": col, "default_country_code": "+1", "output_format": "e164"},
                }
            )

        # Category case/whitespace variants
        if storage_type == "string" and 2 <= distinct_count <= 40:
            norm_groups: dict[str, set[str]] = defaultdict(set)
            for val in counts:
                norm_key = re.sub(r"[\s\-_]+", " ", val.strip().lower())
                norm_groups[norm_key].add(val)
            variants = [sorted(v) for v in norm_groups.values() if len(v) > 1]
            if variants:
                suggested_map: dict[str, str] = {}
                for grp in variants:
                    canonical = grp[0].strip().title() if len(grp[0]) > 3 else grp[0].strip().upper()
                    for item in grp:
                        suggested_map[item] = canonical
                issues.append(
                    {
                        "id": f"category_variants:{col}",
                        "rule": "CATEGORY_VARIANTS",
                        "severity": "warning",
                        "column": col,
                        "count": sum(len(g) for g in variants),
                        "summary": f"{len(variants)} category group(s) in '{col}' differ only by casing/punctuation (e.g. {', '.join(variants[0][:3])}).",
                        "method": "Lowercased & whitespace/hyphen-collapsed grouping.",
                        "row_refs": [],
                        "suggested_operation": "normalize_categories",
                        "suggested_params": {"column": col, "mapping": suggested_map, "case_sensitive": False},
                    }
                )

        # IQR outlier detection for numeric columns
        if num_stats and num_stats["q1"] is not None and num_stats["q3"] is not None and len(numeric_vals) >= 8:
            q1, q3 = num_stats["q1"], num_stats["q3"]
            iqr = q3 - q1
            if iqr > 0:
                lo_fence = q1 - 1.5 * iqr
                hi_fence = q3 + 1.5 * iqr
                outlier_rows: list[int] = []
                outlier_count = 0
                for r_idx, raw in enumerate(vals):
                    try:
                        fv = float(str(raw).strip()) if raw is not None and str(raw).strip() != "" else None
                    except ValueError:
                        fv = None
                    if fv is not None and (fv < lo_fence or fv > hi_fence):
                        outlier_count += 1
                        if len(outlier_rows) < MAX_REF_ROWS:
                            outlier_rows.append(row_ids[r_idx])
                if outlier_count > 0:
                    issues.append(
                        {
                            "id": f"outlier:{col}",
                            "rule": "OUTLIER",
                            "severity": "info",
                            "column": col,
                            "count": outlier_count,
                            "summary": f"{outlier_count} potential outlier(s) in '{col}' outside IQR fence [{round(lo_fence, 2)}, {round(hi_fence, 2)}].",
                            "method": "Tukey IQR fence (Q1 - 1.5×IQR, Q3 + 1.5×IQR).",
                            "row_refs": outlier_rows,
                            "suggested_operation": "flag_outliers",
                            "suggested_params": {"column": col, "method": "iqr", "threshold": 1.5},
                        }
                    )

    # Exact duplicate row detection via DuckDB
    exact_dup_count = 0
    if user_cols and n_rows > 0:
        con = duckdb.connect(":memory:")
        try:
            con.register("__sp_tbl", table)
            key_expr = ", ".join(f"COALESCE(TRIM(LOWER(CAST({quote_ident(c)} AS VARCHAR))), '__NULL__')" for c in user_cols)
            dup_res = con.execute(
                f"SELECT COUNT(*) - COUNT(DISTINCT ({key_expr})) FROM __sp_tbl"
            ).fetchone()
            exact_dup_count = int(dup_res[0]) if dup_res else 0
            if exact_dup_count > 0:
                issues.insert(
                    0,
                    {
                        "id": "dup_exact:all",
                        "rule": "DUP_EXACT",
                        "severity": "high",
                        "column": user_cols[0],
                        "count": exact_dup_count,
                        "summary": f"{exact_dup_count} duplicate row(s) detected across all columns (case/trim normalized).",
                        "method": "Normalized tuple hash across all columns.",
                        "row_refs": [],
                        "suggested_operation": "remove_duplicates",
                        "suggested_params": {"columns": user_cols, "keep": "first", "trim": True, "case_sensitive": False},
                    },
                )
        finally:
            con.close()

    # Key duplicate heuristic on obvious *_id or email columns
    id_candidates = [c for c in user_cols if c.lower().endswith("_id") or c.lower() == "id" or EMAIL_COL_RE.search(c)]
    for cand in id_candidates[:3]:
        vals = [str(v).strip().lower() for v in table[cand].to_pylist() if v is not None and str(v).strip() != ""]
        dup_keys = len(vals) - len(set(vals))
        if dup_keys > 0 and dup_keys != exact_dup_count:
            seen_keys: dict[str, int] = {}
            dup_row_refs: list[int] = []
            for r_idx, raw in enumerate(table[cand].to_pylist()):
                if raw is None or str(raw).strip() == "":
                    continue
                k = str(raw).strip().lower()
                if k in seen_keys:
                    if len(dup_row_refs) < MAX_REF_ROWS:
                        dup_row_refs.append(row_ids[r_idx])
                else:
                    seen_keys[k] = row_ids[r_idx]
            issues.insert(
                0,
                {
                    "id": f"dup_key:{cand}",
                    "rule": "DUP_KEY",
                    "severity": "high",
                    "column": cand,
                    "count": dup_keys,
                    "summary": f"{dup_keys} duplicate key value(s) in '{cand}' (case-insensitive, trimmed).",
                    "method": f"Key uniqueness check on '{cand}'.",
                    "row_refs": dup_row_refs,
                    "suggested_operation": "flag_duplicates",
                    "suggested_params": {"columns": [cand], "flag_column": f"{cand}_is_dup", "trim": True, "case_sensitive": False},
                },
            )

    overall_completeness = round(((total_cells - total_missing_cells) / total_cells) * 100.0, 2) if n_rows > 0 and user_cols else 100.0

    profile = {
        "row_count": n_rows,
        "col_count": len(user_cols),
        "completeness_pct": overall_completeness,
        "exact_duplicate_count": exact_dup_count,
        "issue_count": len(issues),
        "columns": col_profiles,
        "sampled": False,
        "sample_size": n_rows,
    }
    return profile, issues

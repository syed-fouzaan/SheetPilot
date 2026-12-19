"""Safe DuckDB SQL template renderer & canonical plan hashing (TRD §5.3, §5.4).

Every identifier is validated against the dataset schema and double-quote escaped.
Every scalar value is escaped as a literal. Zero free-form SQL from users or AI.
Every ordering includes __row_id as the final deterministic tie-breaker.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from typing import Any

from .registry import get_registry

ROW_ID_COL = "__row_id"
SENTINEL_SQL_LIST = "('n/a', 'na', '-', '--', 'null', 'none', 'nil', 'undefined')"
EMAIL_REGEX = r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$"


def quote_ident(name: str) -> str:
    """Safely quote a DuckDB column or table identifier."""
    if "\x00" in name:
        raise ValueError("Identifier cannot contain null bytes.")
    return '"' + name.replace('"', '""') + '"'


def sql_lit(value: Any) -> str:
    """Safely render a scalar Python value as a DuckDB SQL literal."""
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            return "NULL"
        return repr(value)
    text = str(value).replace("'", "''")
    return f"'{text}'"


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def compute_plan_hash(
    dataset_id: str,
    input_version_id: str,
    operations: list[dict[str, Any]],
) -> str:
    """Compute canonical SHA-256 plan hash binding preview -> approval -> commit."""
    registry = get_registry()
    spec_versions = []
    for op in operations:
        name = op.get("operation", "")
        spec = registry.get(name)
        spec_versions.append(spec.version if spec else "unknown")

    payload = {
        "dataset_id": dataset_id,
        "input_version_id": input_version_id,
        "operations": operations,
        "spec_versions": spec_versions,
    }
    return hashlib.sha256(_canonical_json(payload).encode("utf-8")).hexdigest()


def _key_expr(col: str, trim: bool, case_sensitive: bool) -> str:
    expr = f"CAST({quote_ident(col)} AS VARCHAR)"
    if trim:
        expr = f"TRIM({expr})"
    if not case_sensitive:
        expr = f"LOWER({expr})"
    return f"COALESCE({expr}, '__SP_NULL__')"


def _missing_predicate(col: str, treat_empty: bool, treat_sentinels: bool) -> str:
    q = quote_ident(col)
    clauses = [f"{q} IS NULL"]
    if treat_empty:
        clauses.append(f"TRIM(CAST({q} AS VARCHAR)) = ''")
    if treat_sentinels:
        clauses.append(f"LOWER(TRIM(CAST({q} AS VARCHAR))) IN {SENTINEL_SQL_LIST}")
    return "(" + " OR ".join(clauses) + ")"


def _safe_flag_name(base: str, existing: list[str]) -> str:
    candidate = re.sub(r"[^A-Za-z0-9_]+", "_", base).strip("_") or "flag"
    if candidate not in existing:
        return candidate
    i = 2
    while f"{candidate}_{i}" in existing:
        i += 1
    return f"{candidate}_{i}"


@dataclass(frozen=True)
class RenderedOperation:
    op_name: str
    sql: str
    output_columns: list[str]
    destructive: bool
    summary_hint: str


def render_operation_sql(
    input_table: str,
    input_columns: list[str],
    op_name: str,
    raw_params: dict[str, Any],
) -> RenderedOperation:
    """Render a validated Operation Spec call into deterministic DuckDB SQL.

    input_columns MUST exclude __row_id (the renderer preserves __row_id automatically).
    """
    registry = get_registry()
    spec, params, issues = registry.validate_operation(op_name, raw_params, input_columns)
    if issues or spec is None:
        msgs = "; ".join(f"{i.path}: {i.message}" for i in issues)
        raise ValueError(f"Invalid operation '{op_name}': {msgs}")

    src = quote_ident(input_table)
    destructive = spec.is_destructive_for(params)
    user_cols = [c for c in input_columns if c != ROW_ID_COL]

    if op_name == "remove_duplicates":
        cols = params["columns"]
        keep = params["keep"]
        trim = bool(params["trim"])
        case_sensitive = bool(params["case_sensitive"])
        keys = ", ".join(_key_expr(c, trim, case_sensitive) for c in cols)
        if keep == "first":
            sql = (
                f"SELECT * EXCLUDE (__sp_rn) FROM ("
                f"SELECT *, ROW_NUMBER() OVER (PARTITION BY {keys} ORDER BY {ROW_ID_COL} ASC) AS __sp_rn "
                f"FROM {src}) WHERE __sp_rn = 1 ORDER BY {ROW_ID_COL} ASC"
            )
        elif keep == "last":
            sql = (
                f"SELECT * EXCLUDE (__sp_rn) FROM ("
                f"SELECT *, ROW_NUMBER() OVER (PARTITION BY {keys} ORDER BY {ROW_ID_COL} DESC) AS __sp_rn "
                f"FROM {src}) WHERE __sp_rn = 1 ORDER BY {ROW_ID_COL} ASC"
            )
        else:  # none: drop all rows belonging to any duplicate group
            sql = (
                f"SELECT * EXCLUDE (__sp_cnt) FROM ("
                f"SELECT *, COUNT(*) OVER (PARTITION BY {keys}) AS __sp_cnt "
                f"FROM {src}) WHERE __sp_cnt = 1 ORDER BY {ROW_ID_COL} ASC"
            )
        return RenderedOperation(op_name, sql, user_cols, True, f"Remove duplicates on {', '.join(cols)} (keep={keep})")

    if op_name == "flag_duplicates":
        cols = params["columns"]
        flag_col = params["flag_column"]
        trim = bool(params["trim"])
        case_sensitive = bool(params["case_sensitive"])
        keys = ", ".join(_key_expr(c, trim, case_sensitive) for c in cols)
        sql = (
            f"SELECT * EXCLUDE (__sp_cnt), (__sp_cnt > 1) AS {quote_ident(flag_col)} FROM ("
            f"SELECT *, COUNT(*) OVER (PARTITION BY {keys}) AS __sp_cnt FROM {src}"
            f") ORDER BY {ROW_ID_COL} ASC"
        )
        return RenderedOperation(op_name, sql, user_cols + [flag_col], False, f"Flag duplicates on {', '.join(cols)} -> {flag_col}")

    if op_name == "handle_missing":
        cols = params["columns"]
        strategy = params["strategy"]
        fill_value = params.get("fill_value", "")
        treat_empty = bool(params["treat_empty_as_missing"])
        treat_sentinels = bool(params["treat_sentinels_as_missing"])

        if strategy == "drop_rows":
            cond = " OR ".join(_missing_predicate(c, treat_empty, treat_sentinels) for c in cols)
            sql = f"SELECT * FROM {src} WHERE NOT ({cond}) ORDER BY {ROW_ID_COL} ASC"
            return RenderedOperation(op_name, sql, user_cols, True, f"Drop rows with missing values in {', '.join(cols)}")

        if strategy == "flag":
            flag_cols: list[str] = []
            extra_exprs: list[str] = []
            for c in cols:
                fc = _safe_flag_name(f"{c}_is_missing", user_cols + flag_cols)
                flag_cols.append(fc)
                extra_exprs.append(f"{_missing_predicate(c, treat_empty, treat_sentinels)} AS {quote_ident(fc)}")
            sql = f"SELECT *, {', '.join(extra_exprs)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
            return RenderedOperation(op_name, sql, user_cols + flag_cols, False, f"Flag missing values in {', '.join(cols)}")

        select_parts = [ROW_ID_COL]
        for c in user_cols:
            q = quote_ident(c)
            if c not in cols:
                select_parts.append(q)
                continue
            mp = _missing_predicate(c, treat_empty, treat_sentinels)
            if strategy == "fill_constant":
                select_parts.append(f"CASE WHEN {mp} THEN {sql_lit(fill_value)} ELSE CAST({q} AS VARCHAR) END AS {q}")
            elif strategy == "fill_mean":
                select_parts.append(
                    f"CASE WHEN {mp} THEN (SELECT AVG(TRY_CAST({q} AS DOUBLE)) FROM {src}) ELSE TRY_CAST({q} AS DOUBLE) END AS {q}"
                )
            elif strategy == "fill_median":
                select_parts.append(
                    f"CASE WHEN {mp} THEN (SELECT MEDIAN(TRY_CAST({q} AS DOUBLE)) FROM {src}) ELSE TRY_CAST({q} AS DOUBLE) END AS {q}"
                )
            elif strategy == "fill_mode":
                mode_sub = (
                    f"(SELECT {q} FROM {src} WHERE NOT {mp} GROUP BY {q} "
                    f"ORDER BY COUNT(*) DESC, CAST({q} AS VARCHAR) ASC LIMIT 1)"
                )
                select_parts.append(f"CASE WHEN {mp} THEN {mode_sub} ELSE {q} END AS {q}")
            elif strategy == "forward_fill":
                select_parts.append(
                    f"LAST_VALUE(CASE WHEN {mp} THEN NULL ELSE {q} END IGNORE NULLS) "
                    f"OVER (ORDER BY {ROW_ID_COL} ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS {q}"
                )
        sql = f"SELECT {', '.join(select_parts)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, user_cols, False, f"Handle missing ({strategy}) on {', '.join(cols)}")

    if op_name == "normalize_text":
        cols = set(params["columns"])
        trim = bool(params["trim"])
        collapse = bool(params["collapse_spaces"])
        case = params["case"]
        select_parts = [ROW_ID_COL]
        for c in user_cols:
            q = quote_ident(c)
            if c not in cols:
                select_parts.append(q)
                continue
            expr = f"CAST({q} AS VARCHAR)"
            if collapse:
                expr = f"REGEXP_REPLACE({expr}, '\\s+', ' ', 'g')"
            if trim:
                expr = f"TRIM({expr})"
            if case == "lower":
                expr = f"LOWER({expr})"
            elif case == "upper":
                expr = f"UPPER({expr})"
            elif case == "title":
                # Deterministic Unicode-safe title-case expression
                expr = (
                    f"ARRAY_TO_STRING(LIST_TRANSFORM(STRING_SPLIT({expr}, ' '), "
                    f"lambda w: CASE WHEN LENGTH(w) = 0 THEN '' ELSE UPPER(SUBSTRING(w, 1, 1)) || LOWER(SUBSTRING(w, 2)) END), ' ')"
                )
            select_parts.append(f"CASE WHEN {q} IS NULL THEN NULL ELSE {expr} END AS {q}")
        sql = f"SELECT {', '.join(select_parts)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, user_cols, False, f"Normalize text on {', '.join(params['columns'])}")

    if op_name == "normalize_dates":
        cols = set(params["columns"])
        source_formats: list[str] = params["source_formats"]
        target_format: str = params["target_format"]
        on_error: str = params["on_error"]
        select_parts = [ROW_ID_COL]
        extra_cols: list[str] = []
        for c in user_cols:
            q = quote_ident(c)
            if c not in cols:
                select_parts.append(q)
                continue
            parse_exprs = [f"TRY_STRPTIME(TRIM(CAST({q} AS VARCHAR)), {sql_lit(fmt)})" for fmt in source_formats]
            coalesced = f"COALESCE({', '.join(parse_exprs)})"
            formatted = f"STRFTIME({coalesced}, {sql_lit(target_format)})"
            if on_error == "null":
                select_parts.append(f"CASE WHEN {q} IS NULL OR TRIM(CAST({q} AS VARCHAR)) = '' THEN NULL ELSE {formatted} END AS {q}")
            elif on_error == "keep":
                select_parts.append(f"CASE WHEN {coalesced} IS NOT NULL THEN {formatted} ELSE CAST({q} AS VARCHAR) END AS {q}")
            else:  # flag
                select_parts.append(f"CASE WHEN {coalesced} IS NOT NULL THEN {formatted} ELSE CAST({q} AS VARCHAR) END AS {q}")
                fc = _safe_flag_name(f"{c}_date_error", user_cols + extra_cols)
                extra_cols.append(fc)
                select_parts.append(
                    f"({q} IS NOT NULL AND TRIM(CAST({q} AS VARCHAR)) != '' AND {coalesced} IS NULL) AS {quote_ident(fc)}"
                )
        sql = f"SELECT {', '.join(select_parts)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, user_cols + extra_cols, False, f"Normalize dates on {', '.join(params['columns'])} -> {target_format}")

    if op_name == "validate_numeric":
        cols = params["columns"]
        min_v = params.get("min")
        max_v = params.get("max")
        allow_null = bool(params["allow_null"])
        extra_cols: list[str] = []
        extra_exprs: list[str] = []
        for c in cols:
            q = quote_ident(c)
            fc = _safe_flag_name(f"{c}_is_valid", user_cols + extra_cols)
            extra_cols.append(fc)
            num_expr = f"TRY_CAST({q} AS DOUBLE)"
            checks = [f"{num_expr} IS NOT NULL", f"NOT ISNAN({num_expr})", f"ISFINITE({num_expr})"]
            if min_v is not None:
                checks.append(f"{num_expr} >= {sql_lit(float(min_v))}")
            if max_v is not None:
                checks.append(f"{num_expr} <= {sql_lit(float(max_v))}")
            valid_cond = "(" + " AND ".join(checks) + ")"
            if allow_null:
                valid_cond = f"({q} IS NULL OR TRIM(CAST({q} AS VARCHAR)) = '' OR {valid_cond})"
            extra_exprs.append(f"{valid_cond} AS {quote_ident(fc)}")
        sql = f"SELECT *, {', '.join(extra_exprs)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, user_cols + extra_cols, False, f"Validate numeric range on {', '.join(cols)}")

    if op_name == "rename_columns":
        mapping: dict[str, str] = params["mapping"]
        seen = set()
        for c in user_cols:
            target = mapping.get(c, c)
            if target in seen:
                raise ValueError(f"Duplicate target column name '{target}' after rename.")
            seen.add(target)
        select_parts = [ROW_ID_COL]
        new_cols: list[str] = []
        for c in user_cols:
            target = mapping.get(c, c)
            new_cols.append(target)
            if target != c:
                select_parts.append(f"{quote_ident(c)} AS {quote_ident(target)}")
            else:
                select_parts.append(quote_ident(c))
        sql = f"SELECT {', '.join(select_parts)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, new_cols, False, f"Rename {len(mapping)} column(s)")

    if op_name == "reorder_columns":
        requested = [c for c in params["order"] if c in user_cols]
        deduped: list[str] = []
        for c in requested:
            if c not in deduped:
                deduped.append(c)
        remaining = [c for c in user_cols if c not in deduped]
        final_cols = deduped + remaining
        select_parts = [ROW_ID_COL] + [quote_ident(c) for c in final_cols]
        sql = f"SELECT {', '.join(select_parts)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, final_cols, False, "Reorder columns")

    if op_name == "remove_columns":
        drop_set = set(params["columns"])
        final_cols = [c for c in user_cols if c not in drop_set]
        select_parts = [ROW_ID_COL] + [quote_ident(c) for c in final_cols]
        sql = f"SELECT {', '.join(select_parts)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, final_cols, True, f"Remove column(s): {', '.join(params['columns'])}")

    if op_name == "filter_rows":
        logic = " AND " if params["logic"] == "and" else " OR "
        predicates: list[str] = []
        for cond in params["conditions"]:
            q = quote_ident(cond["column"])
            op = cond["operator"]
            val = cond.get("value")
            if op == "is_null":
                predicates.append(f"({q} IS NULL OR TRIM(CAST({q} AS VARCHAR)) = '')")
            elif op == "is_not_null":
                predicates.append(f"({q} IS NOT NULL AND TRIM(CAST({q} AS VARCHAR)) != '')")
            elif op == "eq":
                predicates.append(f"CAST({q} AS VARCHAR) = {sql_lit(str(val) if val is not None else '')}")
            elif op == "neq":
                predicates.append(f"COALESCE(CAST({q} AS VARCHAR), '') != {sql_lit(str(val) if val is not None else '')}")
            elif op in ("gt", "gte", "lt", "lte"):
                sym = {"gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[op]
                if isinstance(val, (int, float)) and not isinstance(val, bool):
                    predicates.append(f"TRY_CAST({q} AS DOUBLE) {sym} {sql_lit(float(val))}")
                else:
                    predicates.append(f"CAST({q} AS VARCHAR) {sym} {sql_lit(str(val or ''))}")
            elif op == "contains":
                predicates.append(f"LOWER(CAST({q} AS VARCHAR)) LIKE '%' || LOWER({sql_lit(str(val or ''))}) || '%'")
            elif op == "not_contains":
                predicates.append(f"LOWER(COALESCE(CAST({q} AS VARCHAR), '')) NOT LIKE '%' || LOWER({sql_lit(str(val or ''))}) || '%'")
            elif op == "starts_with":
                predicates.append(f"LOWER(CAST({q} AS VARCHAR)) LIKE LOWER({sql_lit(str(val or ''))}) || '%'")
            elif op == "ends_with":
                predicates.append(f"LOWER(CAST({q} AS VARCHAR)) LIKE '%' || LOWER({sql_lit(str(val or ''))})")
        where_sql = logic.join(predicates)
        sql = f"SELECT * FROM {src} WHERE ({where_sql}) ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, user_cols, True, f"Filter rows ({len(predicates)} condition(s), {params['logic'].upper()})")

    if op_name == "sort_rows":
        order_parts = []
        for k in params["keys"]:
            q = quote_ident(k["column"])
            direction = "DESC" if k["direction"] == "desc" else "ASC"
            nulls = "NULLS FIRST" if k.get("nulls", "last") == "first" else "NULLS LAST"
            order_parts.append(f"{q} {direction} {nulls}")
        order_parts.append(f"{ROW_ID_COL} ASC")
        sql = f"SELECT * FROM {src} ORDER BY {', '.join(order_parts)}"
        return RenderedOperation(op_name, sql, user_cols, False, f"Sort rows by {', '.join(k['column'] for k in params['keys'])}")

    if op_name == "change_type":
        col = params["column"]
        target_type = params["target_type"]
        on_error = params["on_error"]
        duck_type = {
            "string": "VARCHAR",
            "int64": "BIGINT",
            "float64": "DOUBLE",
            "boolean": "BOOLEAN",
            "date": "DATE",
        }[target_type]
        select_parts = [ROW_ID_COL]
        for c in user_cols:
            q = quote_ident(c)
            if c != col:
                select_parts.append(q)
            else:
                if target_type == "boolean":
                    cast_expr = (
                        f"CASE WHEN LOWER(TRIM(CAST({q} AS VARCHAR))) IN ('true','yes','1','y','t') THEN TRUE "
                        f"WHEN LOWER(TRIM(CAST({q} AS VARCHAR))) IN ('false','no','0','n','f') THEN FALSE "
                        f"ELSE NULL END"
                    )
                elif on_error == "null":
                    cast_expr = f"TRY_CAST({q} AS {duck_type})"
                else:
                    cast_expr = f"CAST({q} AS {duck_type})"
                select_parts.append(f"{cast_expr} AS {q}")
        sql = f"SELECT {', '.join(select_parts)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, user_cols, False, f"Change '{col}' type to {target_type}")

    if op_name == "split_column":
        col = params["column"]
        delim = params["delimiter"]
        out_cols: list[str] = params["output_columns"]
        drop_source = bool(params["drop_source"])
        base_cols = [c for c in user_cols if not (drop_source and c == col)]
        select_parts = [ROW_ID_COL] + [quote_ident(c) for c in base_cols]
        new_added: list[str] = []
        for idx, out_name in enumerate(out_cols, start=1):
            final_name = _safe_flag_name(out_name, base_cols + new_added)
            new_added.append(final_name)
            select_parts.append(
                f"NULLIF(TRIM(SPLIT_PART(COALESCE(CAST({quote_ident(col)} AS VARCHAR), ''), {sql_lit(delim)}, {idx})), '') AS {quote_ident(final_name)}"
            )
        sql = f"SELECT {', '.join(select_parts)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, base_cols + new_added, False, f"Split '{col}' by {delim!r} into {', '.join(new_added)}")

    if op_name == "combine_columns":
        cols = params["columns"]
        sep = params["separator"]
        out_col = _safe_flag_name(params["output_column"], user_cols)
        skip_nulls = bool(params["skip_nulls"])
        if skip_nulls:
            parts = ", ".join(f"NULLIF(TRIM(CAST({quote_ident(c)} AS VARCHAR)), '')" for c in cols)
            expr = f"CONCAT_WS({sql_lit(sep)}, {parts})"
        else:
            parts = f" || {sql_lit(sep)} || ".join(f"COALESCE(CAST({quote_ident(c)} AS VARCHAR), '')" for c in cols)
            expr = f"({parts})"
        sql = f"SELECT *, {expr} AS {quote_ident(out_col)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, user_cols + [out_col], False, f"Combine {', '.join(cols)} -> {out_col}")

    if op_name == "normalize_categories":
        col = params["column"]
        mapping = params["mapping"]
        case_sensitive = bool(params["case_sensitive"])
        select_parts = [ROW_ID_COL]
        for c in user_cols:
            q = quote_ident(c)
            if c != col:
                select_parts.append(q)
                continue
            whens = []
            for k, v in mapping.items():
                if case_sensitive:
                    whens.append(f"WHEN TRIM(CAST({q} AS VARCHAR)) = {sql_lit(k)} THEN {sql_lit(v)}")
                else:
                    whens.append(f"WHEN LOWER(TRIM(CAST({q} AS VARCHAR))) = LOWER({sql_lit(k)}) THEN {sql_lit(v)}")
            if whens:
                expr = f"CASE {' '.join(whens)} ELSE CAST({q} AS VARCHAR) END"
            else:
                expr = f"CAST({q} AS VARCHAR)"
            select_parts.append(f"CASE WHEN {q} IS NULL THEN NULL ELSE {expr} END AS {q}")
        sql = f"SELECT {', '.join(select_parts)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, user_cols, False, f"Normalize {len(mapping)} category mapping(s) in '{col}'")

    if op_name == "flag_outliers":
        col = params["column"]
        method = params["method"]
        threshold = float(params["threshold"])
        raw_flag = params.get("flag_column") or f"{col}_is_outlier"
        flag_col = _safe_flag_name(raw_flag, user_cols)
        q = quote_ident(col)
        num = f"TRY_CAST({q} AS DOUBLE)"
        if method == "iqr":
            stats_cte = (
                f"WITH __sp_s AS ("
                f"SELECT QUANTILE_CONT({num}, 0.25) AS q1, QUANTILE_CONT({num}, 0.75) AS q3 FROM {src}"
                f") "
            )
            cond = (
                f"({num} IS NOT NULL AND (__sp_s.q3 - __sp_s.q1) >= 0 AND "
                f"({num} < (__sp_s.q1 - {sql_lit(threshold)} * (__sp_s.q3 - __sp_s.q1)) OR "
                f"{num} > (__sp_s.q3 + {sql_lit(threshold)} * (__sp_s.q3 - __sp_s.q1))))"
            )
            sql = f"{stats_cte}SELECT {src}.*, {cond} AS {quote_ident(flag_col)} FROM {src} CROSS JOIN __sp_s ORDER BY {src}.{ROW_ID_COL} ASC"
        else:  # zscore
            stats_cte = (
                f"WITH __sp_s AS ("
                f"SELECT AVG({num}) AS mu, STDDEV_POP({num}) AS sd FROM {src}"
                f") "
            )
            cond = (
                f"({num} IS NOT NULL AND __sp_s.sd > 0 AND "
                f"ABS(({num} - __sp_s.mu) / __sp_s.sd) > {sql_lit(threshold)})"
            )
            sql = f"{stats_cte}SELECT {src}.*, {cond} AS {quote_ident(flag_col)} FROM {src} CROSS JOIN __sp_s ORDER BY {src}.{ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, user_cols + [flag_col], False, f"Flag outliers in '{col}' ({method}, k={threshold})")

    if op_name == "normalize_phone":
        col = params["column"]
        cc = str(params["default_country_code"]).strip() or "+1"
        if not cc.startswith("+"):
            cc = "+" + re.sub(r"\D+", "", cc)
        cc_digits = re.sub(r"\D+", "", cc)
        out_fmt = params["output_format"]
        select_parts = [ROW_ID_COL]
        for c in user_cols:
            q = quote_ident(c)
            if c != col:
                select_parts.append(q)
                continue
            digits = f"REGEXP_REPLACE(CAST({q} AS VARCHAR), '[^0-9]', '', 'g')"
            if out_fmt == "digits_only":
                expr = f"CASE WHEN LENGTH({digits}) = 0 THEN NULL ELSE {digits} END"
            else:
                expr = (
                    f"CASE WHEN LENGTH({digits}) = 0 THEN NULL "
                    f"WHEN LENGTH({digits}) = 10 THEN {sql_lit(cc)} || {digits} "
                    f"WHEN STARTS_WITH(TRIM(CAST({q} AS VARCHAR)), '+') THEN '+' || {digits} "
                    f"WHEN LENGTH({digits}) = {10 + len(cc_digits)} AND STARTS_WITH({digits}, {sql_lit(cc_digits)}) THEN '+' || {digits} "
                    f"ELSE '+' || {digits} END"
                )
            select_parts.append(f"CASE WHEN {q} IS NULL THEN NULL ELSE {expr} END AS {q}")
        sql = f"SELECT {', '.join(select_parts)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, user_cols, False, f"Normalize phone numbers in '{col}' ({out_fmt})")

    if op_name == "validate_email":
        col = params["column"]
        allow_null = bool(params["allow_null"])
        raw_flag = params.get("flag_column") or f"{col}_is_valid_email"
        flag_col = _safe_flag_name(raw_flag, user_cols)
        q = quote_ident(col)
        match = f"REGEXP_FULL_MATCH(TRIM(CAST({q} AS VARCHAR)), {sql_lit(EMAIL_REGEX)})"
        if allow_null:
            expr = f"({q} IS NULL OR TRIM(CAST({q} AS VARCHAR)) = '' OR {match})"
        else:
            expr = f"({q} IS NOT NULL AND {match})"
        sql = f"SELECT *, {expr} AS {quote_ident(flag_col)} FROM {src} ORDER BY {ROW_ID_COL} ASC"
        return RenderedOperation(op_name, sql, user_cols + [flag_col], False, f"Validate emails in '{col}' -> {flag_col}")

    raise ValueError(f"Unsupported operation renderer: {op_name}")

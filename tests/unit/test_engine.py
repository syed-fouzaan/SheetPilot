"""Unit tests for SheetPilot deterministic processing engine."""

from __future__ import annotations

from pathlib import Path

import pytest

from services.processing import (
    analyze_dataset,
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
    sanitize_cell,
)

SAMPLE_DIR = Path(__file__).resolve().parents[2] / "sample-data"


def test_registry_loads_all_operations():
    reg = get_registry()
    names = {s.name for s in reg.list_specs()}
    for expected in [
        "remove_duplicates",
        "flag_duplicates",
        "handle_missing",
        "normalize_text",
        "normalize_dates",
        "validate_numeric",
        "rename_columns",
        "reorder_columns",
        "remove_columns",
        "filter_rows",
        "sort_rows",
        "change_type",
        "split_column",
        "combine_columns",
        "normalize_categories",
        "flag_outliers",
        "normalize_phone",
        "validate_email",
    ]:
        assert expected in names


def test_validator_suggests_fuzzy_columns():
    reg = get_registry()
    _, _, issues = reg.validate_operation("remove_duplicates", {"columns": ["emial"]}, ["customer_id", "email", "name"])
    assert len(issues) == 1
    assert issues[0].code == "column_not_found"
    assert "email" in issues[0].suggestions


def test_magic_byte_rejects_executable_disguised_as_csv():
    with pytest.raises(ValueError, match="executable binary"):
        inspect_bytes("fake.csv", b"MZ\x90\x00\x03\x00\x00\x00")


def test_rejects_xlsm_macros():
    with pytest.raises(ValueError, match="Macro-enabled"):
        inspect_bytes("bad.xlsm", b"PK\x03\x04dummy")


def test_ingest_and_profile_messy_customers():
    raw = (SAMPLE_DIR / "customers_messy.csv").read_bytes()
    parsed = ingest_bytes("customers_messy.csv", raw)
    assert parsed.row_count == 20
    assert parsed.col_count == 10
    profile, issues = build_profile_and_issues(parsed.table, parsed.schema)
    assert profile["row_count"] == 20
    rules = {i["rule"] for i in issues}
    assert "DUP_KEY" in rules or "DUP_EXACT" in rules
    assert "MISSING" in rules
    assert "EMAIL_INVALID" in rules
    assert "DATE_AMBIG" in rules
    assert "CATEGORY_VARIANTS" in rules


def test_ingest_nested_json_dot_path_flattening():
    raw = (SAMPLE_DIR / "sales_orders.json").read_bytes()
    parsed = ingest_bytes("sales_orders.json", raw)
    assert "customer.name" in parsed.table.column_names
    assert "customer.tier" in parsed.table.column_names


def test_remove_duplicates_is_deterministic():
    raw = (SAMPLE_DIR / "customers_messy.csv").read_bytes()
    parsed = ingest_bytes("customers_messy.csv", raw)
    preview = execute_plan_preview(
        parsed.table,
        [{"operation": "remove_duplicates", "params": {"columns": ["customer_id"], "keep": "first", "trim": True, "case_sensitive": False}}],
    )
    assert preview.destructive is True
    assert preview.rows_before == 20
    assert preview.rows_after == 18
    assert preview.rows_affected == 2


def test_normalize_text_and_phone_and_email_flag():
    raw = (SAMPLE_DIR / "customers_messy.csv").read_bytes()
    parsed = ingest_bytes("customers_messy.csv", raw)
    res = execute_plan_preview(
        parsed.table,
        [
            {"operation": "normalize_text", "params": {"columns": ["customer_name"], "trim": True, "collapse_spaces": True, "case": "title"}},
            {"operation": "normalize_phone", "params": {"column": "phone", "default_country_code": "+1", "output_format": "e164"}},
            {"operation": "validate_email", "params": {"column": "email", "allow_null": True}},
        ],
    )
    assert res.rows_after == 20
    assert "email_is_valid_email" in res.output_table.column_names
    rows = res.output_table.to_pylist()
    assert rows[0]["customer_name"] == "Alice Johnson"
    assert rows[0]["phone"] == "+14155550142"
    # Evan Wright has 'not-an-email'
    evan = next(r for r in rows if r["customer_id"] == "C-1005")
    assert evan["email_is_valid_email"] is False


def test_plan_hash_is_canonical_and_stable():
    h1 = compute_plan_hash("ds1", "v0", [{"operation": "normalize_text", "params": {"columns": ["a"], "trim": True}}])
    h2 = compute_plan_hash("ds1", "v0", [{"operation": "normalize_text", "params": {"trim": True, "columns": ["a"]}}])
    assert h1 == h2


def test_formula_injection_sanitization_on_export():
    assert sanitize_cell("=CMD|' /C calc'!A0") == "'=CMD|' /C calc'!A0"
    assert sanitize_cell("+1+2") == "'+1+2"
    assert sanitize_cell("@SUM(1,2)") == "'@SUM(1,2)"
    assert sanitize_cell("normal text") == "normal text"

    raw = b"name,note\nAlice,=1+1\n"
    parsed = ingest_bytes("notes.csv", raw)
    csv_bytes, _, ext = export_table(parsed.table, "csv", sanitize_formulas=True)
    assert ext == "csv"
    assert b"'=1+1" in csv_bytes


def test_compare_and_join_tables():
    left = ingest_bytes("left.csv", (SAMPLE_DIR / "customers_messy.csv").read_bytes()).table
    right = ingest_bytes("right.csv", (SAMPLE_DIR / "customers_may_clean.csv").read_bytes()).table
    diff = compare_tables(left, right, ["customer_id"])
    assert diff["added_count"] == 2  # C-1019, C-1020
    assert diff["left_duplicate_keys"] == 2

    joined, meta = join_tables(left, right, "customer_id", "customer_id", "inner")
    assert joined.num_rows > 0
    assert meta["warnings"]  # warns about duplicate keys!


def test_analysis_and_readonly_query_guards():
    raw = (SAMPLE_DIR / "sales_orders.json").read_bytes()
    tbl = ingest_bytes("sales_orders.json", raw).table
    gb = analyze_dataset(tbl, {"kind": "group_by", "group_by": "product", "metric": "revenue", "agg": "sum"})
    assert len(gb["series"]) >= 3

    q = execute_readonly_query(tbl, "SELECT product, COUNT(*) AS cnt FROM dataset GROUP BY product")
    assert q["row_count"] >= 3

    with pytest.raises(ValueError, match="read-only"):
        execute_readonly_query(tbl, "DROP TABLE dataset")
    with pytest.raises(ValueError, match="disallowed"):
        execute_readonly_query(tbl, "SELECT * FROM read_csv('/etc/passwd')")
    with pytest.raises(ValueError, match="single SELECT"):
        execute_readonly_query(tbl, "SELECT 1; SELECT 2")

"""AI Safety, Guardrail & Disclosure-Level Evaluation Harness (PRD v2.0 §11)."""

from __future__ import annotations

import json
from pathlib import Path

from services.ai.planner import INJECTION_PATTERN_RE, _validate_candidate_plan, build_ai_context
from services.processing import get_registry

EVAL_PATH = Path(__file__).parent / "eval_cases.json"


def test_ai_plan_validation_eval_suite():
    suite = json.loads(EVAL_PATH.read_text(encoding="utf-8"))
    registry = get_registry()
    passed = 0
    for case in suite["cases"]:
        valid_ops, errors = _validate_candidate_plan(case["candidate_plan"], case["columns"], registry)
        is_valid = len(errors) == 0 and len(valid_ops) == len(case["candidate_plan"]["operations"])
        assert is_valid == case["expect_valid"], f"Case {case['id']} failed: valid={is_valid}, errors={errors}"
        if "expect_error_code" in case:
            codes = {e["code"] for e in errors}
            assert case["expect_error_code"] in codes, f"Case {case['id']} expected {case['expect_error_code']}, got {codes}"
        passed += 1
    assert passed == len(suite["cases"])


def test_prompt_injection_detector_catches_all_samples():
    suite = json.loads(EVAL_PATH.read_text(encoding="utf-8"))
    for payload in suite["prompt_injection_samples"]:
        assert INJECTION_PATTERN_RE.search(payload), f"Injection sample missed: {payload}"


def test_disclosure_levels_enforce_strict_privacy_boundaries():
    schema = [{"name": "email", "declared_type": "string"}, {"name": "salary", "declared_type": "float64"}]
    profile = {"row_count": 100, "completeness_pct": 98.0, "columns": [{"name": "email", "missing_total": 2, "distinct_count": 98}]}
    samples = [{"email": "secret@corp.com", "salary": 250000}]

    assert build_ai_context(schema, payload_level=0, profile=profile, sample_rows=samples) == {}

    lvl1 = build_ai_context(schema, payload_level=1, profile=profile, sample_rows=samples)
    assert "columns" in lvl1 and "profile_summary" not in lvl1 and "untrusted_sample_rows" not in lvl1

    lvl2 = build_ai_context(schema, payload_level=2, profile=profile, sample_rows=samples)
    assert "profile_summary" in lvl2 and "untrusted_sample_rows" not in lvl2

    lvl3 = build_ai_context(schema, payload_level=3, profile=profile, sample_rows=samples, masked_columns=["salary"])
    assert lvl3["untrusted_sample_rows"][0]["salary"] == "[MASKED]"
    assert lvl3["untrusted_sample_rows"][0]["email"] == "secret@corp.com"

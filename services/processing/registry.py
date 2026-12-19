"""Operation Spec Registry loader & validator (TRD §5).

Loads the canonical packages/operations/registry.json file and validates
operation names, parameters (JSON Schema subset), and dataset column semantics
with fuzzy column suggestions for typos.
"""

from __future__ import annotations

import difflib
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

REGISTRY_PATH = Path(__file__).resolve().parents[2] / "packages" / "operations" / "registry.json"


@dataclass(frozen=True)
class ValidationIssue:
    path: str
    code: str
    message: str
    suggestions: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "path": self.path,
            "code": self.code,
            "message": self.message,
        }
        if self.suggestions:
            out["suggestions"] = self.suggestions
        return out


@dataclass(frozen=True)
class OperationSpec:
    name: str
    version: str
    category: str
    release: str
    title: str
    description: str
    destructive: bool
    reversible: bool
    params_schema: dict[str, Any]
    semantic_validators: list[str]
    ui_hints: dict[str, Any]
    examples: list[dict[str, Any]]
    destructive_when: dict[str, Any] | None = None
    raw: dict[str, Any] = field(default_factory=dict)

    def is_destructive_for(self, params: dict[str, Any]) -> bool:
        if self.destructive:
            return True
        if self.destructive_when:
            return all(params.get(k) == v for k, v in self.destructive_when.items())
        return False

    def to_dict(self) -> dict[str, Any]:
        return dict(self.raw)


def _suggest_columns(target: str, columns: list[str]) -> list[str]:
    return difflib.get_close_matches(target, columns, n=3, cutoff=0.45)


def _check_json_type(value: Any, expected: str | list[str]) -> bool:
    types = [expected] if isinstance(expected, str) else expected
    for t in types:
        if t == "null" and value is None:
            return True
        if t == "boolean" and isinstance(value, bool):
            return True
        if t == "string" and isinstance(value, str):
            return True
        if t == "integer" and isinstance(value, int) and not isinstance(value, bool):
            return True
        if t == "number" and isinstance(value, (int, float)) and not isinstance(value, bool):
            return True
        if t == "array" and isinstance(value, list):
            return True
        if t == "object" and isinstance(value, dict):
            return True
    return False


def _validate_schema_node(
    value: Any,
    schema: dict[str, Any],
    path: str,
    issues: list[ValidationIssue],
) -> None:
    expected_type = schema.get("type")
    if expected_type is not None and not _check_json_type(value, expected_type):
        issues.append(
            ValidationIssue(
                path=path,
                code="invalid_type",
                message=f"Expected type {expected_type}, got {type(value).__name__}.",
            )
        )
        return

    if "enum" in schema and value not in schema["enum"]:
        issues.append(
            ValidationIssue(
                path=path,
                code="invalid_enum",
                message=f"Value {value!r} must be one of {schema['enum']}.",
            )
        )
        return

    if isinstance(value, str) and "minLength" in schema and len(value) < schema["minLength"]:
        issues.append(
            ValidationIssue(
                path=path,
                code="min_length",
                message=f"String must be at least {schema['minLength']} character(s).",
            )
        )

    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in schema and value < schema["minimum"]:
            issues.append(
                ValidationIssue(
                    path=path,
                    code="minimum",
                    message=f"Value must be >= {schema['minimum']}.",
                )
            )
        if "maximum" in schema and value > schema["maximum"]:
            issues.append(
                ValidationIssue(
                    path=path,
                    code="maximum",
                    message=f"Value must be <= {schema['maximum']}.",
                )
            )

    if isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            issues.append(
                ValidationIssue(
                    path=path,
                    code="min_items",
                    message=f"Must provide at least {schema['minItems']} item(s).",
                )
            )
        item_schema = schema.get("items")
        if isinstance(item_schema, dict):
            for idx, item in enumerate(value):
                _validate_schema_node(item, item_schema, f"{path}[{idx}]", issues)

    if isinstance(value, dict):
        props = schema.get("properties", {})
        for req in schema.get("required", []):
            if req not in value:
                issues.append(
                    ValidationIssue(
                        path=f"{path}.{req}",
                        code="required",
                        message=f"Missing required parameter '{req}'.",
                    )
                )
        addl = schema.get("additionalProperties", True)
        for k, v in value.items():
            child_path = f"{path}.{k}"
            if k in props:
                _validate_schema_node(v, props[k], child_path, issues)
            elif addl is False:
                issues.append(
                    ValidationIssue(
                        path=child_path,
                        code="unknown_parameter",
                        message=f"Unknown parameter '{k}'.",
                    )
                )
            elif isinstance(addl, dict):
                _validate_schema_node(v, addl, child_path, issues)


class OperationRegistry:
    def __init__(self, path: Path = REGISTRY_PATH) -> None:
        self._path = path
        data = json.loads(path.read_text(encoding="utf-8"))
        self.schema_version: str = data.get("schema_version", "1.0.0")
        self._specs: dict[str, OperationSpec] = {}
        for item in data["operations"]:
            spec = OperationSpec(
                name=item["name"],
                version=item["version"],
                category=item["category"],
                release=item["release"],
                title=item["title"],
                description=item["description"],
                destructive=bool(item.get("destructive", False)),
                reversible=bool(item.get("reversible", True)),
                params_schema=item["params_schema"],
                semantic_validators=item.get("semantic_validators", []),
                ui_hints=item.get("ui_hints", {}),
                examples=item.get("examples", []),
                destructive_when=item.get("destructive_when"),
                raw=item,
            )
            self._specs[spec.name] = spec

    def list_specs(self) -> list[OperationSpec]:
        return list(self._specs.values())

    def get(self, name: str) -> OperationSpec | None:
        return self._specs.get(name)

    def spec_versions(self) -> dict[str, str]:
        return {name: spec.version for name, spec in self._specs.items()}

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "operations": [spec.to_dict() for spec in self._specs.values()],
        }

    def apply_defaults(self, op_name: str, params: dict[str, Any]) -> dict[str, Any]:
        spec = self.get(op_name)
        if not spec:
            return dict(params)
        merged = dict(params)
        for prop_name, prop_schema in spec.params_schema.get("properties", {}).items():
            if prop_name not in merged and "default" in prop_schema:
                merged[prop_name] = prop_schema["default"]
        return merged

    def validate_operation(
        self,
        op_name: str,
        params: dict[str, Any],
        dataset_columns: list[str],
        path_prefix: str = "operations[0]",
    ) -> tuple[OperationSpec | None, dict[str, Any], list[ValidationIssue]]:
        issues: list[ValidationIssue] = []
        spec = self.get(op_name)
        if spec is None:
            suggestions = difflib.get_close_matches(op_name, list(self._specs.keys()), n=3, cutoff=0.45)
            issues.append(
                ValidationIssue(
                    path=f"{path_prefix}.operation",
                    code="unknown_operation",
                    message=f"Unknown operation '{op_name}'.",
                    suggestions=suggestions,
                )
            )
            return None, dict(params), issues

        if not isinstance(params, dict):
            issues.append(
                ValidationIssue(
                    path=f"{path_prefix}.params",
                    code="invalid_type",
                    message="Operation params must be an object.",
                )
            )
            return spec, {}, issues

        normalized = self.apply_defaults(op_name, params)
        _validate_schema_node(normalized, spec.params_schema, f"{path_prefix}.params", issues)

        col_set = set(dataset_columns)
        for validator in spec.semantic_validators:
            if validator == "columns_exist":
                cols = normalized.get("columns") or normalized.get("order") or []
                if isinstance(cols, list):
                    for idx, col in enumerate(cols):
                        if isinstance(col, str) and col not in col_set:
                            key_name = "order" if "order" in normalized else "columns"
                            issues.append(
                                ValidationIssue(
                                    path=f"{path_prefix}.params.{key_name}[{idx}]",
                                    code="column_not_found",
                                    message=f"Column '{col}' does not exist.",
                                    suggestions=_suggest_columns(col, dataset_columns),
                                )
                            )
            elif validator == "single_column_exists":
                col = normalized.get("column")
                if isinstance(col, str) and col not in col_set:
                    issues.append(
                        ValidationIssue(
                            path=f"{path_prefix}.params.column",
                            code="column_not_found",
                            message=f"Column '{col}' does not exist.",
                            suggestions=_suggest_columns(col, dataset_columns),
                        )
                    )
            elif validator == "new_column_not_exists":
                new_col = normalized.get("flag_column")
                if isinstance(new_col, str) and new_col in col_set:
                    issues.append(
                        ValidationIssue(
                            path=f"{path_prefix}.params.flag_column",
                            code="column_already_exists",
                            message=f"Column '{new_col}' already exists. Choose a different name.",
                        )
                    )
            elif validator == "mapping_keys_exist":
                mapping = normalized.get("mapping")
                if isinstance(mapping, dict):
                    if not mapping:
                        issues.append(
                            ValidationIssue(
                                path=f"{path_prefix}.params.mapping",
                                code="empty_mapping",
                                message="Provide at least one column rename mapping.",
                            )
                        )
                    for old_name in mapping:
                        if old_name not in col_set:
                            issues.append(
                                ValidationIssue(
                                    path=f"{path_prefix}.params.mapping.{old_name}",
                                    code="column_not_found",
                                    message=f"Column '{old_name}' does not exist.",
                                    suggestions=_suggest_columns(old_name, dataset_columns),
                                )
                            )
            elif validator == "not_all_columns":
                cols = normalized.get("columns")
                if isinstance(cols, list) and col_set and col_set.issubset(set(cols)):
                    issues.append(
                        ValidationIssue(
                            path=f"{path_prefix}.params.columns",
                            code="cannot_remove_all_columns",
                            message="At least one column must remain in the dataset.",
                        )
                    )
            elif validator == "condition_columns_exist":
                conds = normalized.get("conditions")
                if isinstance(conds, list):
                    for idx, cond in enumerate(conds):
                        if isinstance(cond, dict):
                            col = cond.get("column")
                            if isinstance(col, str) and col not in col_set:
                                issues.append(
                                    ValidationIssue(
                                        path=f"{path_prefix}.params.conditions[{idx}].column",
                                        code="column_not_found",
                                        message=f"Column '{col}' does not exist.",
                                        suggestions=_suggest_columns(col, dataset_columns),
                                    )
                                )
            elif validator == "sort_keys_exist":
                keys = normalized.get("keys")
                if isinstance(keys, list):
                    for idx, key in enumerate(keys):
                        if isinstance(key, dict):
                            col = key.get("column")
                            if isinstance(col, str) and col not in col_set:
                                issues.append(
                                    ValidationIssue(
                                        path=f"{path_prefix}.params.keys[{idx}].column",
                                        code="column_not_found",
                                        message=f"Column '{col}' does not exist.",
                                        suggestions=_suggest_columns(col, dataset_columns),
                                    )
                                )

        return spec, normalized, issues


_DEFAULT_REGISTRY: OperationRegistry | None = None


def get_registry() -> OperationRegistry:
    global _DEFAULT_REGISTRY
    if _DEFAULT_REGISTRY is None:
        _DEFAULT_REGISTRY = OperationRegistry()
    return _DEFAULT_REGISTRY

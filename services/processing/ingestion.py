"""Hardened file ingestion pipeline (TRD §8).

Supports CSV, XLSX, and JSON (array-of-objects & NDJSON).
Includes magic-byte sniffing, encoding/delimiter detection, zip-bomb ratio
guards, formula-never-evaluated XLSX reading, dot-path JSON flattening,
type inference with confidence scores, and stable __row_id assignment.
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import re
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pyarrow as pa

try:
    import defusedxml  # noqa: F401
    defusedxml.defuse_stdlib()
except Exception:
    pass

MAX_XLSX_COMPRESSION_RATIO = 100.0
MAX_XLSX_DECOMPRESSED_BYTES = 150 * 1024 * 1024  # 150 MB guard against zip bombs
MAX_JSON_FLATTEN_DEPTH = 4
ALLOWED_EXTENSIONS = {".csv", ".xlsx", ".json", ".ndjson"}
SENTINEL_VALUES = {"n/a", "na", "-", "--", "null", "none", "nil", "undefined"}
DATE_ISO_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
DATE_SLASH_RE = re.compile(r"^\d{1,2}/\d{1,2}/\d{4}$")
DATE_DASH_DMY_RE = re.compile(r"^\d{1,2}-\d{1,2}-\d{4}$")
INT_RE = re.compile(r"^[+-]?\d+$")
FLOAT_RE = re.compile(r"^[+-]?(\d+\.\d*|\.\d+|\d+[eE][+-]?\d+|\d+\.\d+[eE][+-]?\d+)$")


@dataclass
class ColumnInference:
    name: str
    inferred_type: str
    confidence: float
    null_count: int = 0
    sample_values: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "inferred_type": self.inferred_type,
            "confidence": round(self.confidence, 3),
            "null_count": self.null_count,
            "sample_values": self.sample_values,
        }


@dataclass
class InspectionResult:
    filename: str
    format: str
    sha256: str
    size_bytes: int
    encoding: str | None = None
    delimiter: str | None = None
    sheets: list[str] = field(default_factory=list)
    selected_sheet: str | None = None
    json_mode: str | None = None
    columns: list[ColumnInference] = field(default_factory=list)
    preview_rows: list[dict[str, Any]] = field(default_factory=list)
    estimated_rows: int = 0
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "filename": self.filename,
            "format": self.format,
            "sha256": self.sha256,
            "size_bytes": self.size_bytes,
            "encoding": self.encoding,
            "delimiter": self.delimiter,
            "sheets": self.sheets,
            "selected_sheet": self.selected_sheet,
            "json_mode": self.json_mode,
            "columns": [c.to_dict() for c in self.columns],
            "preview_rows": self.preview_rows,
            "estimated_rows": self.estimated_rows,
            "warnings": self.warnings,
        }


@dataclass
class ParsedDataset:
    table: pa.Table
    schema: list[dict[str, Any]]
    row_count: int
    col_count: int
    sha256: str
    format: str
    warnings: list[str] = field(default_factory=list)


def _detect_format(filename: str, data: bytes) -> str:
    ext = Path(filename).suffix.lower()
    if ext == ".xlsm":
        raise ValueError("Macro-enabled Excel files (.xlsm) are rejected for security. Save as .xlsx or .csv.")
    if ext not in ALLOWED_EXTENSIONS:
        raise ValueError(
            f"Unsupported file extension '{ext or '(none)'}'. Supported formats: CSV (.csv), Excel (.xlsx), JSON (.json, .ndjson)."
        )

    if len(data) == 0:
        raise ValueError("Uploaded file is empty.")

    # Reject obvious binary executables disguised as CSV/JSON
    if data[:2] == b"MZ" or data[:4] == b"\x7fELF" or data[:4] in (b"\xfe\xed\xfa\xce", b"\xce\xfa\xed\xfe", b"\xca\xfe\xba\xbe"):
        raise ValueError("File content appears to be an executable binary, not tabular data.")

    if ext == ".xlsx":
        if data[:4] != b"PK\x03\x04":
            raise ValueError("File extension is .xlsx, but magic bytes do not match a valid ZIP/OOXML workbook.")
        _verify_xlsx_safety(data)
        return "xlsx"

    if data[:4] == b"PK\x03\x04":
        raise ValueError(f"File extension is '{ext}', but content is a ZIP archive. Rename or re-export as valid {ext}.")

    if ext == ".csv":
        # Reject files full of NUL bytes unless UTF-16 BOM
        if b"\x00" in data[:1024] and not (data.startswith(b"\xff\xfe") or data.startswith(b"\xfe\xff")):
            raise ValueError("CSV file contains binary NUL bytes without a UTF-16 BOM.")
        return "csv"

    return "json"


def _verify_xlsx_safety(data: bytes) -> None:
    """Guard against zip bombs and missing OOXML structure."""
    try:
        with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
            names = set(zf.namelist())
            if "[Content_Types].xml" not in names:
                raise ValueError("ZIP archive is not a valid XLSX workbook (missing [Content_Types].xml).")
            total_compressed = 0
            total_uncompressed = 0
            for info in zf.infolist():
                total_compressed += max(info.compress_size, 1)
                total_uncompressed += info.file_size
                if "vbaProject.bin" in info.filename:
                    raise ValueError("Workbook contains VBA macros, which are rejected for security.")
            if total_uncompressed > MAX_XLSX_DECOMPRESSED_BYTES:
                raise ValueError("XLSX decompressed size exceeds safety limit (zip-bomb protection).")
            if total_uncompressed / max(total_compressed, 1) > MAX_XLSX_COMPRESSION_RATIO:
                raise ValueError("XLSX compression ratio exceeds safety limit (zip-bomb protection).")
    except zipfile.BadZipFile as exc:
        raise ValueError("XLSX file is corrupted or not a valid ZIP archive.") from exc


def _detect_encoding(data: bytes) -> str:
    if data.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    if data.startswith(b"\xff\xfe") or data.startswith(b"\xfe\xff"):
        return "utf-16"
    try:
        data.decode("utf-8")
        return "utf-8"
    except UnicodeDecodeError:
        return "cp1252"


def _detect_delimiter(text_sample: str) -> str:
    try:
        dialect = csv.Sniffer().sniff(text_sample, delimiters=",;\t|")
        return dialect.delimiter
    except csv.Error:
        first_line = text_sample.splitlines()[0] if text_sample else ""
        counts = {d: first_line.count(d) for d in (",", ";", "\t", "|")}
        best = max(counts, key=lambda d: counts[d])
        return best if counts[best] > 0 else ","


def _dedupe_headers(headers: list[str]) -> list[str]:
    seen: dict[str, int] = {}
    out: list[str] = []
    for idx, raw in enumerate(headers):
        name = (str(raw) if raw is not None else "").strip() or f"column_{idx + 1}"
        if name == "__row_id":
            name = "row_id_src"
        if name in seen:
            seen[name] += 1
            out.append(f"{name}_{seen[name]}")
        else:
            seen[name] = 1
            out.append(name)
    return out


def _flatten_dict(obj: Any, prefix: str = "", depth: int = 0) -> dict[str, Any]:
    out: dict[str, Any] = {}
    if not isinstance(obj, dict):
        out[prefix or "value"] = obj
        return out
    for k, v in obj.items():
        key = f"{prefix}.{k}" if prefix else str(k)
        if isinstance(v, dict) and depth < MAX_JSON_FLATTEN_DEPTH:
            out.update(_flatten_dict(v, key, depth + 1))
        elif isinstance(v, (dict, list)):
            out[key] = json.dumps(v, ensure_ascii=False)
        else:
            out[key] = v
    return out


def _infer_column_type(values: list[str | None]) -> tuple[str, float]:
    non_empty = [v.strip() for v in values if v is not None and v.strip() != "" and v.strip().lower() not in SENTINEL_VALUES]
    if not non_empty:
        return "string", 0.5

    total = len(non_empty)
    int_ok = sum(1 for v in non_empty if INT_RE.match(v))
    if int_ok / total >= 0.95:
        return "int64", int_ok / total

    float_ok = sum(1 for v in non_empty if INT_RE.match(v) or FLOAT_RE.match(v))
    if float_ok / total >= 0.95:
        return "float64", float_ok / total

    bool_ok = sum(1 for v in non_empty if v.lower() in {"true", "false", "yes", "no", "y", "n"})
    if bool_ok / total >= 0.95:
        return "boolean", bool_ok / total

    date_ok = sum(
        1 for v in non_empty if DATE_ISO_RE.match(v) or DATE_SLASH_RE.match(v) or DATE_DASH_DMY_RE.match(v)
    )
    if date_ok / total >= 0.85:
        return "date", date_ok / total

    return "string", 1.0


def _build_inferences(headers: list[str], rows: list[list[str | None]]) -> list[ColumnInference]:
    sample = rows[:500]
    results: list[ColumnInference] = []
    for col_idx, col_name in enumerate(headers):
        col_vals = [r[col_idx] if col_idx < len(r) else None for r in sample]
        null_count = sum(1 for v in col_vals if v is None or v.strip() == "")
        inferred_type, confidence = _infer_column_type(col_vals)
        samples = [str(v) for v in col_vals if v is not None and str(v).strip() != ""][:5]
        results.append(
            ColumnInference(
                name=col_name,
                inferred_type=inferred_type,
                confidence=confidence,
                null_count=null_count,
                sample_values=samples,
            )
        )
    return results


def _read_csv_rows(
    data: bytes,
    encoding: str | None = None,
    delimiter: str | None = None,
    max_rows: int | None = None,
) -> tuple[list[str], list[list[str | None]], str, str, list[str]]:
    warnings: list[str] = []
    enc = encoding or _detect_encoding(data)
    text = data.decode(enc, errors="replace")
    delim = delimiter or _detect_delimiter(text[:8192])

    reader = csv.reader(io.StringIO(text), delimiter=delim)
    try:
        raw_headers = next(reader)
    except StopIteration as exc:
        raise ValueError("CSV file contains no header row.") from exc

    headers = _dedupe_headers(raw_headers)
    n_cols = len(headers)
    rows: list[list[str | None]] = []
    short_rows = 0
    long_rows = 0

    for idx, raw_row in enumerate(reader):
        if max_rows is not None and idx >= max_rows:
            break
        if not any(cell != "" for cell in raw_row):
            continue
        if len(raw_row) < n_cols:
            short_rows += 1
            raw_row = raw_row + [""] * (n_cols - len(raw_row))
        elif len(raw_row) > n_cols:
            long_rows += 1
            raw_row = raw_row[:n_cols]
        # Preserve NULL vs empty string distinction: CSV empty field is kept as ""
        rows.append([cell for cell in raw_row])

    if short_rows:
        warnings.append(f"{short_rows} row(s) had fewer columns than the header and were padded with empty strings.")
    if long_rows:
        warnings.append(f"{long_rows} row(s) had extra columns beyond the header and were truncated.")
    return headers, rows, enc, delim, warnings


def _read_xlsx_rows(
    data: bytes,
    sheet_name: str | None = None,
    max_rows: int | None = None,
) -> tuple[list[str], list[list[str | None]], list[str], str, list[str]]:
    import openpyxl

    warnings: list[str] = []
    wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    try:
        sheets = list(wb.sheetnames)
        if not sheets:
            raise ValueError("XLSX workbook contains no worksheets.")
        chosen = sheet_name if sheet_name in sheets else sheets[0]
        ws = wb[chosen]

        merged = getattr(ws, "merged_cells", None)
        if merged and len(merged.ranges) > 0:
            warnings.append(f"Worksheet '{chosen}' contains {len(merged.ranges)} merged cell range(s); values flattened in read-only mode.")

        row_iter = ws.iter_rows(values_only=True)
        try:
            raw_headers = list(next(row_iter))
        except StopIteration as exc:
            raise ValueError(f"Worksheet '{chosen}' is empty.") from exc

        headers = _dedupe_headers([str(h) if h is not None else "" for h in raw_headers])
        n_cols = len(headers)
        rows: list[list[str | None]] = []
        for idx, raw_row in enumerate(row_iter):
            if max_rows is not None and idx >= max_rows:
                break
            if raw_row is None or not any(v is not None and str(v) != "" for v in raw_row):
                continue
            vals: list[str | None] = []
            for c in range(n_cols):
                v = raw_row[c] if c < len(raw_row) else None
                vals.append(None if v is None else str(v))
            rows.append(vals)
        return headers, rows, sheets, chosen, warnings
    finally:
        wb.close()


def _read_json_rows(
    data: bytes,
    max_rows: int | None = None,
) -> tuple[list[str], list[list[str | None]], str, list[str]]:
    warnings: list[str] = []
    text = data.decode("utf-8-sig", errors="replace").strip()
    if not text:
        raise ValueError("JSON file is empty.")

    records: list[dict[str, Any]] = []
    json_mode = "array"
    try:
        parsed = json.loads(text)
        if isinstance(parsed, list):
            if not all(isinstance(r, dict) for r in parsed[:50]):
                raise ValueError("JSON array must contain objects (e.g. [{\"col\": \"val\"}, ...]).")
            records = parsed[:max_rows] if max_rows else parsed
        elif isinstance(parsed, dict):
            # Support common wrapper objects like {"data": [...]}
            list_values = [k for k, v in parsed.items() if isinstance(v, list) and v and isinstance(v[0], dict)]
            if len(list_values) == 1:
                warnings.append(f"Extracted array from top-level key '{list_values[0]}'.")
                arr = parsed[list_values[0]]
                records = arr[:max_rows] if max_rows else arr
            else:
                records = [parsed]
        else:
            raise ValueError("JSON must be an array of objects or newline-delimited JSON (NDJSON).")
    except json.JSONDecodeError:
        json_mode = "ndjson"
        for line_no, line in enumerate(text.splitlines(), start=1):
            stripped = line.strip()
            if not stripped:
                continue
            try:
                obj = json.loads(stripped)
            except json.JSONDecodeError as exc:
                raise ValueError(f"Invalid NDJSON on line {line_no}: {exc.msg}") from exc
            if not isinstance(obj, dict):
                raise ValueError(f"NDJSON line {line_no} is not a JSON object.")
            records.append(obj)
            if max_rows is not None and len(records) >= max_rows:
                break

    if not records:
        raise ValueError("JSON file contains zero records.")

    flattened = [_flatten_dict(r) for r in records]
    ordered_keys: list[str] = []
    key_set: set[str] = set()
    for rec in flattened:
        for k in rec:
            if k not in key_set:
                key_set.add(k)
                ordered_keys.append(k)

    headers = _dedupe_headers(ordered_keys)
    rows: list[list[str | None]] = []
    for rec in flattened:
        row: list[str | None] = []
        for k in ordered_keys:
            v = rec.get(k)
            if v is None:
                row.append(None)
            elif isinstance(v, bool):
                row.append("true" if v else "false")
            else:
                row.append(str(v))
        rows.append(row)

    if any("." in h for h in headers):
        warnings.append("Nested JSON objects were flattened using dot-path notation (parent.child).")
    return headers, rows, json_mode, warnings


def inspect_bytes(
    filename: str,
    data: bytes,
    encoding: str | None = None,
    delimiter: str | None = None,
    sheet_name: str | None = None,
) -> InspectionResult:
    """Validate and preview the first 100 rows without creating a dataset."""
    fmt = _detect_format(filename, data)
    sha = hashlib.sha256(data).hexdigest()

    result = InspectionResult(
        filename=filename,
        format=fmt,
        sha256=sha,
        size_bytes=len(data),
    )

    if fmt == "csv":
        headers, rows, enc, delim, warnings = _read_csv_rows(data, encoding=encoding, delimiter=delimiter, max_rows=100)
        result.encoding = enc
        result.delimiter = delim
        result.warnings = warnings
        result.estimated_rows = max(0, data.count(b"\n") - 1) if len(rows) == 100 else len(rows)
    elif fmt == "xlsx":
        headers, rows, sheets, chosen, warnings = _read_xlsx_rows(data, sheet_name=sheet_name, max_rows=100)
        result.sheets = sheets
        result.selected_sheet = chosen
        result.warnings = warnings
        result.estimated_rows = len(rows)
    else:
        headers, rows, json_mode, warnings = _read_json_rows(data, max_rows=100)
        result.json_mode = json_mode
        result.warnings = warnings
        result.estimated_rows = len(rows)

    result.columns = _build_inferences(headers, rows)
    result.preview_rows = [
        {headers[i]: (r[i] if i < len(r) else None) for i in range(len(headers))}
        for r in rows[:100]
    ]
    return result


def ingest_bytes(
    filename: str,
    data: bytes,
    max_rows: int = 100_000,
    encoding: str | None = None,
    delimiter: str | None = None,
    sheet_name: str | None = None,
    type_overrides: dict[str, str] | None = None,
) -> ParsedDataset:
    """Parse uploaded bytes into a canonical PyArrow Table with stable __row_id."""
    fmt = _detect_format(filename, data)
    sha = hashlib.sha256(data).hexdigest()
    warnings: list[str] = []

    if fmt == "csv":
        headers, rows, _, _, warnings = _read_csv_rows(data, encoding=encoding, delimiter=delimiter, max_rows=max_rows + 1)
    elif fmt == "xlsx":
        headers, rows, _, _, warnings = _read_xlsx_rows(data, sheet_name=sheet_name, max_rows=max_rows + 1)
    else:
        headers, rows, _, warnings = _read_json_rows(data, max_rows=max_rows + 1)

    if len(rows) > max_rows:
        raise ValueError(f"Dataset exceeds row limit of {max_rows:,} rows.")

    inferences = _build_inferences(headers, rows)
    overrides = type_overrides or {}

    # Preserve raw values safely as VARCHAR in canonical storage when mixed types exist,
    # while recording inferred canonical types in schema metadata (never silently drop values!).
    arrays: dict[str, pa.Array] = {
        "__row_id": pa.array(list(range(1, len(rows) + 1)), type=pa.int64())
    }
    schema_meta: list[dict[str, Any]] = []

    for col_idx, col_name in enumerate(headers):
        col_values = [r[col_idx] if col_idx < len(r) else None for r in rows]
        inf = inferences[col_idx]
        declared = overrides.get(col_name, inf.inferred_type)

        arr: pa.Array
        if declared == "int64":
            parsed_ints: list[int | None] = []
            ok = True
            for v in col_values:
                if v is None or v.strip() == "" or v.strip().lower() in SENTINEL_VALUES:
                    parsed_ints.append(None)
                elif INT_RE.match(v.strip()):
                    parsed_ints.append(int(v.strip()))
                else:
                    ok = False
                    break
            if ok and col_values:
                arr = pa.array(parsed_ints, type=pa.int64())
            else:
                arr = pa.array(col_values, type=pa.string())
                declared = "string"
                warnings.append(f"Column '{col_name}' had non-integer values; kept as string so no values were lost.")
        elif declared == "float64":
            parsed_floats: list[float | None] = []
            ok = True
            for v in col_values:
                if v is None or v.strip() == "" or v.strip().lower() in SENTINEL_VALUES:
                    parsed_floats.append(None)
                else:
                    try:
                        fv = float(v.strip())
                        if fv != fv or fv in (float("inf"), float("-inf")):
                            parsed_floats.append(None)
                        else:
                            parsed_floats.append(fv)
                    except ValueError:
                        ok = False
                        break
            if ok and col_values:
                arr = pa.array(parsed_floats, type=pa.float64())
            else:
                arr = pa.array(col_values, type=pa.string())
                declared = "string"
                warnings.append(f"Column '{col_name}' had non-numeric values; kept as string so no values were lost.")
        else:
            arr = pa.array(col_values, type=pa.string())
            if declared not in ("string", "boolean", "date"):
                declared = "string"

        arrays[col_name] = arr
        schema_meta.append(
            {
                "name": col_name,
                "inferred_type": inf.inferred_type,
                "declared_type": declared,
                "confidence": round(inf.confidence, 3),
                "storage_type": str(arr.type),
            }
        )

    table = pa.table(arrays)
    return ParsedDataset(
        table=table,
        schema=schema_meta,
        row_count=len(rows),
        col_count=len(headers),
        sha256=sha,
        format=fmt,
        warnings=warnings,
    )

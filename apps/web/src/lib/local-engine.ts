/**
 * SheetPilot Local Engine (Browser-side deterministic runtime)
 *
 * Mirrors services/processing semantics exactly so Local Mode (Netlify static)
 * works 100% end-to-end with zero server, zero account, and zero API key.
 * All mutations follow preview -> explicit approval (plan_hash) -> atomic commit
 * to an immutable version tree persisted in IndexedDB.
 */

import Papa from "papaparse";
import * as XLSX from "xlsx";
import registryJson from "@/data/registry.json";
import { getLocalDB, type LocalDatasetRecord, type LocalVersionRecord } from "./local-db";
import { computeHealthScore } from "./health-score";
import { recordTelemetry, timedOp } from "./observability";
import type {
  CanonicalType,
  CellValue,
  ColumnProfile,
  ColumnSchema,
  CompareResult,
  DataRow,
  DatasetProfile,
  DatasetSummary,
  DatasetVersionMeta,
  OperationCall,
  OperationRecordMeta,
  OperationSpec,
  PreviewSummary,
  QualityIssue,
  SavedWorkflow,
} from "./types";

export const OPERATION_REGISTRY = registryJson.operations as OperationSpec[];

const SENTINELS = new Set(["n/a", "na", "-", "--", "null", "none", "nil", "undefined"]);
const EMAIL_RE = /^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$/;
const INT_RE = /^[+-]?\d+$/;
const FLOAT_RE = /^[+-]?(\d+\.\d*|\.\d+|\d+[eE][+-]?\d+|\d+\.\d+[eE][+-]?\d+)$/;
const DATE_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_SLASH_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const DATE_DASH_DMY_RE = /^(\d{1,2})-(\d{1,2})-(\d{4})$/;
const FORMULA_PREFIXES = ["=", "+", "-", "@", "\t", "\r"];

export function uid(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function sha256Hex(input: ArrayBuffer | string): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : new Uint8Array(input);
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  let h = 0;
  for (let i = 0; i < bytes.length; i++) h = (h * 31 + bytes[i]) >>> 0;
  return h.toString(16).padStart(8, "0");
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(obj[k])}`).join(",")}}`;
}

export async function computePlanHash(
  datasetId: string,
  inputVersionId: string,
  operations: OperationCall[],
): Promise<string> {
  const specVersions = operations.map((op) => OPERATION_REGISTRY.find((s) => s.name === op.operation)?.version ?? "unknown");
  return sha256Hex(
    canonicalStringify({
      dataset_id: datasetId,
      input_version_id: inputVersionId,
      operations,
      spec_versions: specVersions,
    }),
  );
}

export function sanitizeCellForExport(value: CellValue, enabled = true): CellValue {
  if (!enabled || typeof value !== "string" || value.length === 0) return value;
  return FORMULA_PREFIXES.includes(value[0]) ? `'${value}` : value;
}

function isMissing(value: CellValue, treatEmpty = true, treatSentinels = false): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "number") return Number.isNaN(value) || !Number.isFinite(value);
  const s = String(value);
  if (treatEmpty && s.trim() === "") return true;
  if (treatSentinels && SENTINELS.has(s.trim().toLowerCase())) return true;
  return false;
}

function toNum(v: CellValue): number | null {
  if (v === null || v === undefined || typeof v === "boolean") return null;
  const s = String(v).trim();
  if (s === "" || SENTINELS.has(s.toLowerCase())) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function dedupeHeaders(raw: string[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((r, i) => {
    let name = (r ?? "").toString().trim() || `column_${i + 1}`;
    if (name === "__row_id") name = "row_id_src";
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name}_${count}`;
  });
}

function flattenObject(obj: unknown, prefix = "", depth = 0): Record<string, CellValue> {
  const out: Record<string, CellValue> = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    out[prefix || "value"] = obj === undefined ? null : (obj as CellValue);
    return out;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v) && depth < 4) {
      Object.assign(out, flattenObject(v, key, depth + 1));
    } else if (v && typeof v === "object") {
      out[key] = JSON.stringify(v);
    } else {
      out[key] = v === undefined ? null : (v as CellValue);
    }
  }
  return out;
}

function inferType(values: CellValue[]): { type: CanonicalType; confidence: number } {
  const clean = values
    .map((v) => (v === null || v === undefined ? "" : String(v).trim()))
    .filter((s) => s !== "" && !SENTINELS.has(s.toLowerCase()));
  if (clean.length === 0) return { type: "string", confidence: 0.5 };
  const n = clean.length;
  const intCount = clean.filter((s) => INT_RE.test(s)).length;
  if (intCount / n >= 0.95) return { type: "int64", confidence: intCount / n };
  const floatCount = clean.filter((s) => INT_RE.test(s) || FLOAT_RE.test(s)).length;
  if (floatCount / n >= 0.95) return { type: "float64", confidence: floatCount / n };
  const boolCount = clean.filter((s) => ["true", "false", "yes", "no"].includes(s.toLowerCase())).length;
  if (boolCount / n >= 0.95) return { type: "boolean", confidence: boolCount / n };
  const dateCount = clean.filter((s) => DATE_ISO_RE.test(s) || DATE_SLASH_RE.test(s) || DATE_DASH_DMY_RE.test(s)).length;
  if (dateCount / n >= 0.85) return { type: "date", confidence: dateCount / n };
  return { type: "string", confidence: 1.0 };
}

export interface LocalFileInspection {
  filename: string;
  format: "csv" | "xlsx" | "json";
  sha256: string;
  size_bytes: number;
  sheets: string[];
  selected_sheet?: string;
  delimiter?: string;
  columns: { name: string; inferred_type: CanonicalType; confidence: number }[];
  rows: DataRow[];
  raw_columns: string[];
  warnings: string[];
}

export async function inspectAndParseLocalFile(
  file: File,
  options?: { sheetName?: string; delimiter?: string },
): Promise<LocalFileInspection> {
  return timedOp(
    { category: "upload", name: `parse.${file.name.split(".").pop()?.toLowerCase() || "file"}`, meta: { size_bytes: file.size } },
    async () => _inspectAndParseLocalFileInner(file, options),
  );
}

async function _inspectAndParseLocalFileInner(
  file: File,
  options?: { sheetName?: string; delimiter?: string },
): Promise<LocalFileInspection> {
  const name = file.name;
  const lower = name.toLowerCase();
  const warnings: string[] = [];

  if (lower.endsWith(".xlsm")) {
    throw new Error("Macro-enabled Excel files (.xlsm) are blocked for security. Save as .xlsx or .csv.");
  }
  const buffer = await file.arrayBuffer();
  if (buffer.byteLength === 0) throw new Error("Uploaded file is empty.");
  const sha = await sha256Hex(buffer);

  let format: "csv" | "xlsx" | "json";
  let headers: string[] = [];
  let rowArrays: CellValue[][] = [];
  let sheets: string[] = [];
  let selectedSheet: string | undefined;
  let delimiter: string | undefined;

  if (lower.endsWith(".xlsx")) {
    format = "xlsx";
    const bytes = new Uint8Array(buffer);
    if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) {
      throw new Error("File extension is .xlsx, but bytes do not match a valid ZIP/OOXML workbook.");
    }
    const wb = XLSX.read(buffer, { type: "array", cellFormula: false, cellHTML: false });
    sheets = wb.SheetNames;
    if (!sheets.length) throw new Error("Workbook contains no sheets.");
    selectedSheet = options?.sheetName && sheets.includes(options.sheetName) ? options.sheetName : sheets[0];
    const ws = wb.Sheets[selectedSheet];
    if (ws["!merges"] && ws["!merges"].length > 0) {
      warnings.push(`Sheet '${selectedSheet}' has ${ws["!merges"].length} merged cell range(s); read as flattened values.`);
    }
    const matrix = XLSX.utils.sheet_to_json<CellValue[]>(ws, { header: 1, defval: null, raw: false });
    if (!matrix.length) throw new Error(`Sheet '${selectedSheet}' is empty.`);
    headers = dedupeHeaders(matrix[0].map((v) => (v === null || v === undefined ? "" : String(v))));
    rowArrays = matrix
      .slice(1)
      .filter((r) => r.some((cell) => cell !== null && String(cell).trim() !== ""))
      .map((r) => headers.map((_, i) => (i < r.length ? r[i] ?? null : null)));
  } else if (lower.endsWith(".json") || lower.endsWith(".ndjson")) {
    format = "json";
    const text = new TextDecoder("utf-8").decode(buffer).replace(/^\uFEFF/, "").trim();
    if (!text) throw new Error("JSON file is empty.");
    let records: Record<string, unknown>[] = [];
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        records = parsed.filter((r) => r && typeof r === "object");
      } else if (parsed && typeof parsed === "object") {
        const listKey = Object.keys(parsed).find((k) => Array.isArray((parsed as Record<string, unknown>)[k]));
        if (listKey) {
          records = ((parsed as Record<string, unknown>)[listKey] as unknown[]).filter(
            (r) => r && typeof r === "object",
          ) as Record<string, unknown>[];
          warnings.push(`Extracted records array from top-level key '${listKey}'.`);
        } else {
          records = [parsed as Record<string, unknown>];
        }
      }
    } catch {
      records = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l, idx) => {
          try {
            return JSON.parse(l) as Record<string, unknown>;
          } catch {
            throw new Error(`Invalid NDJSON on line ${idx + 1}.`);
          }
        });
    }
    if (!records.length) throw new Error("JSON file contains zero object records.");
    const flattened = records.map((r) => flattenObject(r));
    const keySet = new Set<string>();
    const rawKeys: string[] = [];
    for (const rec of flattened) {
      for (const k of Object.keys(rec)) {
        if (!keySet.has(k)) {
          keySet.add(k);
          rawKeys.push(k);
        }
      }
    }
    headers = dedupeHeaders(rawKeys);
    if (headers.some((h) => h.includes("."))) {
      warnings.push("Nested JSON objects were flattened with dot-path keys (parent.child).");
    }
    rowArrays = flattened.map((rec) => rawKeys.map((k) => rec[k] ?? null));
  } else if (lower.endsWith(".csv") || lower.endsWith(".tsv")) {
    format = "csv";
    const text = new TextDecoder("utf-8").decode(buffer).replace(/^\uFEFF/, "");
    if (text.includes("\0")) throw new Error("CSV file contains binary NUL bytes.");
    const parsed = Papa.parse<string[]>(text, {
      skipEmptyLines: true,
      delimiter: options?.delimiter || "",
    });
    if (!parsed.data.length) throw new Error("CSV file contains no rows.");
    delimiter = parsed.meta.delimiter;
    headers = dedupeHeaders(parsed.data[0]);
    rowArrays = parsed.data.slice(1).map((r) => headers.map((_, i) => (i < r.length ? r[i] : "")));
  } else {
    throw new Error("Unsupported file format. Upload a .csv, .xlsx, .json, or .ndjson file.");
  }

  if (rowArrays.length > 100_000) {
    throw new Error("Dataset exceeds local workspace safety limit of 100,000 rows.");
  }

  const rows: DataRow[] = rowArrays.map((arr, idx) => {
    const row = { __row_id: idx + 1 } as DataRow;
    headers.forEach((h, cIdx) => {
      row[h] = arr[cIdx] ?? null;
    });
    return row;
  });

  const sample = rows.slice(0, 500);
  const columns = headers.map((h) => {
    const inf = inferType(sample.map((r) => r[h]));
    return { name: h, inferred_type: inf.type, confidence: Number(inf.confidence.toFixed(3)) };
  });

  return {
    filename: name,
    format,
    sha256: sha,
    size_bytes: buffer.byteLength,
    sheets,
    selected_sheet: selectedSheet,
    delimiter,
    columns,
    rows,
    raw_columns: headers,
    warnings,
  };
}

function computeNumericStats(nums: number[]) {
  if (!nums.length) return { min: null, max: null, mean: null, median: null, std: null, q1: null, q3: null };
  const s = [...nums].sort((a, b) => a - b);
  const n = s.length;
  const q = (p: number) => {
    const pos = p * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo);
  };
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const variance = s.reduce((a, x) => a + (x - mean) ** 2, 0) / n;
  const r = (v: number) => Number(v.toFixed(4));
  return { min: r(s[0]), max: r(s[n - 1]), mean: r(mean), median: r(q(0.5)), std: r(Math.sqrt(variance)), q1: r(q(0.25)), q3: r(q(0.75)) };
}

export function profileLocalTable(
  rows: DataRow[],
  columns: string[],
  schema?: ColumnSchema[],
): { profile: DatasetProfile; issues: QualityIssue[] } {
  const n = rows.length;
  const schemaMap = new Map((schema ?? []).map((s) => [s.name, s]));
  const colProfiles: ColumnProfile[] = [];
  const issues: QualityIssue[] = [];
  let totalMissing = 0;

  for (const col of columns) {
    let nullCount = 0;
    let emptyCount = 0;
    let wsOnlyCount = 0;
    let sentinelCount = 0;
    const missingRefs: number[] = [];
    const wsPadRefs: number[] = [];
    let wsPadTotal = 0;
    const emailBadRefs: number[] = [];
    let emailBadTotal = 0;
    const phoneBadRefs: number[] = [];
    let phoneBadTotal = 0;
    const dateAmbigRefs: number[] = [];
    const dateFormats: Record<string, number> = {};
    const typeBuckets: Record<string, number> = {};
    const counts = new Map<string, number>();
    const numericVals: number[] = [];
    const lengths: number[] = [];

    for (const row of rows) {
      const v = row[col];
      const rid = row.__row_id;
      if (v === null || v === undefined) {
        nullCount++;
        if (missingRefs.length < 25) missingRefs.push(rid);
        continue;
      }
      const s = String(v);
      if (s === "") {
        emptyCount++;
        if (missingRefs.length < 25) missingRefs.push(rid);
        continue;
      }
      const stripped = s.trim();
      if (stripped === "") {
        wsOnlyCount++;
        if (missingRefs.length < 25) missingRefs.push(rid);
        continue;
      }
      if (SENTINELS.has(stripped.toLowerCase())) {
        sentinelCount++;
        if (missingRefs.length < 25) missingRefs.push(rid);
        continue;
      }
      if (s !== stripped || /\s{2,}/.test(s)) {
        wsPadTotal++;
        if (wsPadRefs.length < 25) wsPadRefs.push(rid);
      }

      counts.set(s, (counts.get(s) ?? 0) + 1);
      lengths.push(s.length);

      const nv = toNum(stripped);
      if (nv !== null) {
        numericVals.push(nv);
        typeBuckets.number = (typeBuckets.number ?? 0) + 1;
      } else if (DATE_ISO_RE.test(stripped)) {
        dateFormats["YYYY-MM-DD"] = (dateFormats["YYYY-MM-DD"] ?? 0) + 1;
        typeBuckets.date = (typeBuckets.date ?? 0) + 1;
      } else if (DATE_SLASH_RE.test(stripped)) {
        const m = DATE_SLASH_RE.exec(stripped)!;
        const a = Number(m[1]);
        const b = Number(m[2]);
        if (a <= 12 && b <= 12 && a !== b) {
          if (dateAmbigRefs.length < 25) dateAmbigRefs.push(rid);
          dateFormats["DD/MM or MM/DD (ambiguous)"] = (dateFormats["DD/MM or MM/DD (ambiguous)"] ?? 0) + 1;
        } else if (a > 12) {
          dateFormats["DD/MM/YYYY"] = (dateFormats["DD/MM/YYYY"] ?? 0) + 1;
        } else {
          dateFormats["MM/DD/YYYY"] = (dateFormats["MM/DD/YYYY"] ?? 0) + 1;
        }
        typeBuckets.date = (typeBuckets.date ?? 0) + 1;
      } else if (DATE_DASH_DMY_RE.test(stripped)) {
        dateFormats["DD-MM-YYYY"] = (dateFormats["DD-MM-YYYY"] ?? 0) + 1;
        typeBuckets.date = (typeBuckets.date ?? 0) + 1;
      } else {
        typeBuckets.text = (typeBuckets.text ?? 0) + 1;
      }

      if (/(email|e_mail|mail)/i.test(col) && !EMAIL_RE.test(stripped)) {
        emailBadTotal++;
        if (emailBadRefs.length < 25) emailBadRefs.push(rid);
      }
      if (/(phone|mobile|tel|contact)/i.test(col)) {
        const digits = stripped.replace(/\D+/g, "");
        if (digits.length < 7 || digits.length > 15) {
          phoneBadTotal++;
          if (phoneBadRefs.length < 25) phoneBadRefs.push(rid);
        }
      }
    }

    const missingTotal = nullCount + emptyCount + wsOnlyCount + sentinelCount;
    totalMissing += missingTotal;
    const completeness = n > 0 ? Number((((n - missingTotal) / n) * 100).toFixed(2)) : 100;
    const nonMissingCount = n - missingTotal;
    const topValues = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([value, count]) => ({ value, count }));

    const meta = schemaMap.get(col);
    const numStats =
      numericVals.length > 0 && numericVals.length >= nonMissingCount * 0.6
        ? computeNumericStats(numericVals)
        : null;

    colProfiles.push({
      name: col,
      storage_type: meta?.declared_type ?? "string",
      inferred_type: meta?.inferred_type ?? inferType(rows.slice(0, 300).map((r) => r[col])).type,
      declared_type: meta?.declared_type ?? inferType(rows.slice(0, 300).map((r) => r[col])).type,
      confidence: meta?.confidence ?? 1.0,
      total_rows: n,
      null_count: nullCount,
      empty_count: emptyCount,
      whitespace_only_count: wsOnlyCount,
      sentinel_count: sentinelCount,
      missing_total: missingTotal,
      completeness_pct: completeness,
      distinct_count: counts.size,
      duplicate_values_count: Math.max(0, nonMissingCount - counts.size),
      numeric_stats: numStats,
      text_stats: lengths.length
        ? {
            min_length: Math.min(...lengths),
            max_length: Math.max(...lengths),
            avg_length: Number((lengths.reduce((a, b) => a + b, 0) / lengths.length).toFixed(1)),
          }
        : null,
      date_formats: dateFormats,
      top_values: topValues,
    });

    if (missingTotal > 0) {
      const parts: string[] = [];
      if (nullCount) parts.push(`${nullCount} null`);
      if (emptyCount) parts.push(`${emptyCount} empty`);
      if (wsOnlyCount) parts.push(`${wsOnlyCount} whitespace`);
      if (sentinelCount) parts.push(`${sentinelCount} sentinel`);
      issues.push({
        id: `missing:${col}`,
        rule: "MISSING",
        severity: completeness >= 80 ? "warning" : "high",
        column: col,
        count: missingTotal,
        summary: `${missingTotal} missing value(s) in '${col}' (${parts.join(", ")}).`,
        method: "Exact cell inspection separating NULL, empty string, whitespace-only, and sentinel tokens.",
        row_refs: missingRefs,
        suggested_operation: "handle_missing",
        suggested_params: {
          columns: [col],
          strategy: "flag",
          treat_empty_as_missing: true,
          treat_sentinels_as_missing: sentinelCount > 0,
        },
      });
    }
    if (wsPadTotal > 0) {
      issues.push({
        id: `whitespace:${col}`,
        rule: "WHITESPACE",
        severity: "info",
        column: col,
        count: wsPadTotal,
        summary: `${wsPadTotal} value(s) in '${col}' contain leading, trailing, or double spaces.`,
        method: "Trim & repeated-whitespace check.",
        row_refs: wsPadRefs,
        suggested_operation: "normalize_text",
        suggested_params: { columns: [col], trim: true, collapse_spaces: true, case: "unchanged" },
      });
    }
    if (Object.keys(dateFormats).length > 1 || dateAmbigRefs.length > 0) {
      issues.push({
        id: `date_ambig:${col}`,
        rule: "DATE_AMBIG",
        severity: "warning",
        column: col,
        count: dateAmbigRefs.length || Object.values(dateFormats).reduce((a, b) => a + b, 0),
        summary: `Mixed or ambiguous date formats in '${col}': ${Object.entries(dateFormats)
          .map(([k, v]) => `${k} (${v})`)
          .join(", ")}.`,
        method: "Pattern classifier + DD/MM vs MM/DD ambiguity test (both parts <= 12).",
        row_refs: dateAmbigRefs,
        suggested_operation: "normalize_dates",
        suggested_params: {
          columns: [col],
          source_formats: ["%Y-%m-%d", "%d/%m/%Y", "%m/%d/%Y"],
          target_format: "%Y-%m-%d",
          on_error: "flag",
        },
      });
    }
    if (emailBadTotal > 0) {
      issues.push({
        id: `email_invalid:${col}`,
        rule: "EMAIL_INVALID",
        severity: "high",
        column: col,
        count: emailBadTotal,
        summary: `${emailBadTotal} malformed email address(es) in '${col}'.`,
        method: "RFC-style email regex check.",
        row_refs: emailBadRefs,
        suggested_operation: "validate_email",
        suggested_params: { column: col, allow_null: true },
      });
    }
    if (phoneBadTotal > 0) {
      issues.push({
        id: `phone_invalid:${col}`,
        rule: "PHONE_INVALID",
        severity: "warning",
        column: col,
        count: phoneBadTotal,
        summary: `${phoneBadTotal} phone value(s) outside 7–15 digits in '${col}'.`,
        method: "Digit count validation after stripping punctuation.",
        row_refs: phoneBadRefs,
        suggested_operation: "normalize_phone",
        suggested_params: { column: col, default_country_code: "+1", output_format: "e164" },
      });
    }
    if (Object.keys(typeBuckets).length > 1) {
      const sorted = Object.entries(typeBuckets).sort((a, b) => b[1] - a[1]);
      issues.push({
        id: `type_mix:${col}`,
        rule: "TYPE_MIX",
        severity: "warning",
        column: col,
        count: Object.values(typeBuckets).reduce((a, b) => a + b, 0) - sorted[0][1],
        summary: `Mixed types in '${col}': ${sorted.map(([k, v]) => `${k} (${v})`).join(", ")}.`,
        method: "Per-cell numeric/date/text distribution check.",
        row_refs: [],
        suggested_operation: typeBuckets.number ? "validate_numeric" : "normalize_dates",
        suggested_params: typeBuckets.number
          ? { columns: [col] }
          : { columns: [col], source_formats: ["%Y-%m-%d", "%d/%m/%Y", "%m/%d/%Y"], target_format: "%Y-%m-%d", on_error: "flag" },
      });
    }
    if (counts.size >= 2 && counts.size <= 40) {
      const groups = new Map<string, string[]>();
      for (const val of counts.keys()) {
        const key = val.trim().toLowerCase().replace(/[\s\-_]+/g, " ");
        const arr = groups.get(key) ?? [];
        arr.push(val);
        groups.set(key, arr);
      }
      const variants = Array.from(groups.values()).filter((g) => g.length > 1);
      if (variants.length > 0) {
        const suggestedMap: Record<string, string> = {};
        for (const grp of variants) {
          const canonical = grp[0].trim().length <= 3 ? grp[0].trim().toUpperCase() : toTitleCase(grp[0].trim());
          for (const item of grp) suggestedMap[item] = canonical;
        }
        issues.push({
          id: `category_variants:${col}`,
          rule: "CATEGORY_VARIANTS",
          severity: "warning",
          column: col,
          count: variants.reduce((a, g) => a + g.length, 0),
          summary: `${variants.length} category group(s) in '${col}' differ only by casing or punctuation (e.g. ${variants[0].slice(0, 3).join(", ")}).`,
          method: "Lowercased & whitespace/hyphen-collapsed grouping.",
          row_refs: [],
          suggested_operation: "normalize_categories",
          suggested_params: { column: col, mapping: suggestedMap, case_sensitive: false },
        });
      }
    }
    if (numStats && numStats.q1 !== null && numStats.q3 !== null && numericVals.length >= 8) {
      const iqr = numStats.q3 - numStats.q1;
      if (iqr > 0) {
        const lo = numStats.q1 - 1.5 * iqr;
        const hi = numStats.q3 + 1.5 * iqr;
        const oRefs: number[] = [];
        let oCount = 0;
        for (const row of rows) {
          const nv = toNum(row[col]);
          if (nv !== null && (nv < lo || nv > hi)) {
            oCount++;
            if (oRefs.length < 25) oRefs.push(row.__row_id);
          }
        }
        if (oCount > 0) {
          issues.push({
            id: `outlier:${col}`,
            rule: "OUTLIER",
            severity: "info",
            column: col,
            count: oCount,
            summary: `${oCount} potential outlier(s) in '${col}' outside Tukey IQR fence [${lo.toFixed(1)}, ${hi.toFixed(1)}].`,
            method: "Tukey IQR fence (Q1 − 1.5×IQR, Q3 + 1.5×IQR).",
            row_refs: oRefs,
            suggested_operation: "flag_outliers",
            suggested_params: { column: col, method: "iqr", threshold: 1.5 },
          });
        }
      }
    }
  }

  // Exact duplicates
  const exactSeen = new Set<string>();
  let exactDupCount = 0;
  for (const row of rows) {
    const key = columns.map((c) => String(row[c] ?? "__NULL__").trim().toLowerCase()).join("\u001f");
    if (exactSeen.has(key)) exactDupCount++;
    else exactSeen.add(key);
  }
  if (exactDupCount > 0) {
    issues.unshift({
      id: "dup_exact:all",
      rule: "DUP_EXACT",
      severity: "high",
      column: columns[0] ?? "",
      count: exactDupCount,
      summary: `${exactDupCount} exact duplicate row(s) detected across all columns.`,
      method: "Normalized tuple hash across all columns.",
      row_refs: [],
      suggested_operation: "remove_duplicates",
      suggested_params: { columns, keep: "first", trim: true, case_sensitive: false },
    });
  }

  // Key duplicates on *_id / email
  const idCols = columns.filter((c) => /(_id$|^id$|email)/i.test(c)).slice(0, 3);
  for (const col of idCols) {
    const seen = new Set<string>();
    const refs: number[] = [];
    let dups = 0;
    for (const row of rows) {
      const v = row[col];
      if (isMissing(v, true, false)) continue;
      const k = String(v).trim().toLowerCase();
      if (seen.has(k)) {
        dups++;
        if (refs.length < 25) refs.push(row.__row_id);
      } else {
        seen.add(k);
      }
    }
    if (dups > 0 && dups !== exactDupCount) {
      issues.unshift({
        id: `dup_key:${col}`,
        rule: "DUP_KEY",
        severity: "high",
        column: col,
        count: dups,
        summary: `${dups} duplicate key value(s) in '${col}' (case-insensitive, trimmed).`,
        method: `Key uniqueness check on '${col}'.`,
        row_refs: refs,
        suggested_operation: "flag_duplicates",
        suggested_params: { columns: [col], flag_column: `${col}_is_dup`, trim: true, case_sensitive: false },
      });
    }
  }

  const totalCells = Math.max(n * columns.length, 1);
  return {
    profile: {
      row_count: n,
      col_count: columns.length,
      completeness_pct: n > 0 && columns.length > 0 ? Number((((totalCells - totalMissing) / totalCells) * 100).toFixed(2)) : 100,
      exact_duplicate_count: exactDupCount,
      issue_count: issues.length,
      columns: colProfiles,
      sampled: false,
      sample_size: n,
    },
    issues,
  };
}

function toTitleCase(input: string): string {
  return input
    .split(" ")
    .map((w) => (w.length === 0 ? "" : w[0].toUpperCase() + w.slice(1).toLowerCase()))
    .join(" ");
}

function safeFlagName(base: string, existing: string[]): string {
  const clean = base.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "flag";
  if (!existing.includes(clean)) return clean;
  let i = 2;
  while (existing.includes(`${clean}_${i}`)) i++;
  return `${clean}_${i}`;
}

function parseWithFormat(raw: string, fmt: string): Date | null {
  const s = raw.trim();
  const months: Record<string, number> = {
    jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
    may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7, sep: 8, september: 8,
    oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
  };
  let m: RegExpExecArray | null;
  let y = 0, mo = -1, d = 0;

  if (fmt === "%Y-%m-%d" && (m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s))) {
    y = +m[1]; mo = +m[2] - 1; d = +m[3];
  } else if (fmt === "%Y/%m/%d" && (m = /^(\d{4})\/(\d{2})\/(\d{2})$/.exec(s))) {
    y = +m[1]; mo = +m[2] - 1; d = +m[3];
  } else if (fmt === "%d/%m/%Y" && (m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) {
    d = +m[1]; mo = +m[2] - 1; y = +m[3];
  } else if (fmt === "%m/%d/%Y" && (m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s))) {
    mo = +m[1] - 1; d = +m[2]; y = +m[3];
  } else if (fmt === "%d-%m-%Y" && (m = /^(\d{1,2})-(\d{1,2})-(\d{4})$/.exec(s))) {
    d = +m[1]; mo = +m[2] - 1; y = +m[3];
  } else if (fmt === "%m-%d-%Y" && (m = /^(\d{1,2})-(\d{1,2})-(\d{4})$/.exec(s))) {
    mo = +m[1] - 1; d = +m[2]; y = +m[3];
  } else if ((fmt === "%d %b %Y" || fmt === "%d %B %Y") && (m = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/.exec(s))) {
    d = +m[1]; mo = months[m[2].toLowerCase()] ?? -1; y = +m[3];
  } else if (fmt === "%b %d, %Y" && (m = /^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(s))) {
    mo = months[m[1].toLowerCase()] ?? -1; d = +m[2]; y = +m[3];
  } else {
    return null;
  }

  if (mo < 0 || mo > 11 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo || dt.getUTCDate() !== d) return null;
  return dt;
}

function formatDate(dt: Date, fmt: string): string {
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  if (fmt === "%d/%m/%Y") return `${d}/${m}/${y}`;
  if (fmt === "%m/%d/%Y") return `${m}/${d}/${y}`;
  if (fmt === "%d-%m-%Y") return `${d}-${m}-${y}`;
  return `${y}-${m}-${d}`;
}

function cloneRow(r: DataRow): DataRow {
  return { ...r };
}

function makeKey(row: DataRow, cols: string[], trim: boolean, caseSensitive: boolean): string {
  return cols
    .map((c) => {
      const raw = row[c];
      if (raw === null || raw === undefined) return "__SP_NULL__";
      let s = String(raw);
      if (trim) s = s.trim();
      if (!caseSensitive) s = s.toLowerCase();
      return s;
    })
    .join("\u001f");
}

function applySingleOperation(
  inputRows: DataRow[],
  inputCols: string[],
  op: OperationCall,
): { rows: DataRow[]; columns: string[]; destructive: boolean; summary: string } {
  const p = op.params;
  let rows = inputRows.map(cloneRow);
  let cols = [...inputCols];

  switch (op.operation) {
    case "remove_duplicates": {
      const keyCols = (p.columns as string[]) ?? [];
      if (!keyCols.length) throw new Error("Select at least one column for duplicate matching.");
      const keep = (p.keep as string) ?? "first";
      const trim = Boolean(p.trim);
      const caseSens = p.case_sensitive !== false;
      const counts = new Map<string, number>();
      const seen = new Set<string>();
      for (const r of rows) {
        const k = makeKey(r, keyCols, trim, caseSens);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      if (keep === "none") {
        rows = rows.filter((r) => (counts.get(makeKey(r, keyCols, trim, caseSens)) ?? 0) === 1);
      } else if (keep === "last") {
        const rev: DataRow[] = [];
        for (let i = rows.length - 1; i >= 0; i--) {
          const k = makeKey(rows[i], keyCols, trim, caseSens);
          if (!seen.has(k)) {
            seen.add(k);
            rev.push(rows[i]);
          }
        }
        rows = rev.reverse();
      } else {
        rows = rows.filter((r) => {
          const k = makeKey(r, keyCols, trim, caseSens);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      }
      return { rows, columns: cols, destructive: true, summary: `Remove duplicates on ${keyCols.join(", ")} (keep=${keep})` };
    }

    case "flag_duplicates": {
      const keyCols = (p.columns as string[]) ?? [];
      const flagCol = safeFlagName(String(p.flag_column || "is_duplicate"), cols);
      const trim = p.trim !== false;
      const caseSens = Boolean(p.case_sensitive);
      const counts = new Map<string, number>();
      for (const r of rows) {
        const k = makeKey(r, keyCols, trim, caseSens);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      rows.forEach((r) => {
        r[flagCol] = (counts.get(makeKey(r, keyCols, trim, caseSens)) ?? 0) > 1;
      });
      return { rows, columns: [...cols, flagCol], destructive: false, summary: `Flag duplicates on ${keyCols.join(", ")} → ${flagCol}` };
    }

    case "handle_missing": {
      const targetCols = (p.columns as string[]) ?? [];
      const strategy = String(p.strategy || "fill_constant");
      const fillVal = String(p.fill_value ?? "");
      const te = p.treat_empty_as_missing !== false;
      const ts = Boolean(p.treat_sentinels_as_missing);

      if (strategy === "drop_rows") {
        rows = rows.filter((r) => !targetCols.some((c) => isMissing(r[c], te, ts)));
        return { rows, columns: cols, destructive: true, summary: `Drop rows with missing values in ${targetCols.join(", ")}` };
      }
      if (strategy === "flag") {
        const added: string[] = [];
        for (const c of targetCols) {
          const fc = safeFlagName(`${c}_is_missing`, [...cols, ...added]);
          added.push(fc);
          rows.forEach((r) => {
            r[fc] = isMissing(r[c], te, ts);
          });
        }
        return { rows, columns: [...cols, ...added], destructive: false, summary: `Flag missing values in ${targetCols.join(", ")}` };
      }
      for (const c of targetCols) {
        if (strategy === "fill_constant") {
          rows.forEach((r) => {
            if (isMissing(r[c], te, ts)) r[c] = fillVal;
          });
        } else if (strategy === "fill_mean" || strategy === "fill_median") {
          const nums = rows.map((r) => (isMissing(r[c], te, ts) ? null : toNum(r[c]))).filter((x): x is number => x !== null);
          const stats = computeNumericStats(nums);
          const repl = strategy === "fill_mean" ? stats.mean : stats.median;
          if (repl !== null) {
            rows.forEach((r) => {
              if (isMissing(r[c], te, ts)) r[c] = repl;
            });
          }
        } else if (strategy === "fill_mode") {
          const freq = new Map<string, number>();
          rows.forEach((r) => {
            if (!isMissing(r[c], te, ts)) {
              const s = String(r[c]);
              freq.set(s, (freq.get(s) ?? 0) + 1);
            }
          });
          const mode = Array.from(freq.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
          if (mode !== undefined) {
            rows.forEach((r) => {
              if (isMissing(r[c], te, ts)) r[c] = mode;
            });
          }
        } else if (strategy === "forward_fill") {
          let last: CellValue = null;
          rows.forEach((r) => {
            if (isMissing(r[c], te, ts)) r[c] = last;
            else last = r[c];
          });
        }
      }
      return { rows, columns: cols, destructive: false, summary: `Handle missing (${strategy}) on ${targetCols.join(", ")}` };
    }

    case "normalize_text": {
      const targetCols = (p.columns as string[]) ?? [];
      const trim = p.trim !== false;
      const collapse = p.collapse_spaces !== false;
      const kase = String(p.case || "unchanged");
      for (const r of rows) {
        for (const c of targetCols) {
          if (r[c] === null || r[c] === undefined) continue;
          let s = String(r[c]);
          if (collapse) s = s.replace(/\s+/g, " ");
          if (trim) s = s.trim();
          if (kase === "lower") s = s.toLowerCase();
          else if (kase === "upper") s = s.toUpperCase();
          else if (kase === "title") s = toTitleCase(s);
          r[c] = s;
        }
      }
      return { rows, columns: cols, destructive: false, summary: `Normalize text on ${targetCols.join(", ")}` };
    }

    case "normalize_dates": {
      const targetCols = (p.columns as string[]) ?? [];
      const srcFmts = (p.source_formats as string[]) ?? ["%Y-%m-%d", "%d/%m/%Y", "%m/%d/%Y"];
      const dstFmt = String(p.target_format || "%Y-%m-%d");
      const onError = String(p.on_error || "keep");
      const added: string[] = [];
      for (const c of targetCols) {
        let fc = "";
        if (onError === "flag") {
          fc = safeFlagName(`${c}_date_error`, [...cols, ...added]);
          added.push(fc);
        }
        for (const r of rows) {
          const v = r[c];
          if (v === null || v === undefined || String(v).trim() === "") {
            if (fc) r[fc] = false;
            continue;
          }
          let parsed: Date | null = null;
          for (const fmt of srcFmts) {
            parsed = parseWithFormat(String(v), fmt);
            if (parsed) break;
          }
          if (parsed) {
            r[c] = formatDate(parsed, dstFmt);
            if (fc) r[fc] = false;
          } else {
            if (onError === "null") r[c] = null;
            if (fc) r[fc] = true;
          }
        }
      }
      return { rows, columns: [...cols, ...added], destructive: false, summary: `Normalize dates on ${targetCols.join(", ")} → ${dstFmt}` };
    }

    case "validate_numeric": {
      const targetCols = (p.columns as string[]) ?? [];
      const minV = p.min !== undefined && p.min !== null && p.min !== "" ? Number(p.min) : null;
      const maxV = p.max !== undefined && p.max !== null && p.max !== "" ? Number(p.max) : null;
      const allowNull = p.allow_null !== false;
      const added: string[] = [];
      for (const c of targetCols) {
        const fc = safeFlagName(`${c}_is_valid`, [...cols, ...added]);
        added.push(fc);
        for (const r of rows) {
          if (isMissing(r[c], true, false)) {
            r[fc] = allowNull;
            continue;
          }
          const nv = toNum(r[c]);
          let valid = nv !== null;
          if (valid && minV !== null && nv! < minV) valid = false;
          if (valid && maxV !== null && nv! > maxV) valid = false;
          r[fc] = valid;
        }
      }
      return { rows, columns: [...cols, ...added], destructive: false, summary: `Validate numeric bounds on ${targetCols.join(", ")}` };
    }

    case "rename_columns": {
      const mapping = (p.mapping as Record<string, string>) ?? {};
      const newCols = cols.map((c) => mapping[c] || c);
      if (new Set(newCols).size !== newCols.length) {
        throw new Error("Duplicate target column name after rename.");
      }
      rows = rows.map((r) => {
        const nr = { __row_id: r.__row_id } as DataRow;
        cols.forEach((c, i) => {
          nr[newCols[i]] = r[c];
        });
        return nr;
      });
      return { rows, columns: newCols, destructive: false, summary: `Rename ${Object.keys(mapping).length} column(s)` };
    }

    case "reorder_columns": {
      const order = ((p.order as string[]) ?? []).filter((c) => cols.includes(c));
      const deduped = Array.from(new Set(order));
      const remaining = cols.filter((c) => !deduped.includes(c));
      return { rows, columns: [...deduped, ...remaining], destructive: false, summary: "Reorder columns" };
    }

    case "remove_columns": {
      const drop = new Set((p.columns as string[]) ?? []);
      const remaining = cols.filter((c) => !drop.has(c));
      if (!remaining.length) throw new Error("At least one column must remain.");
      rows.forEach((r) => {
        drop.forEach((c) => delete r[c]);
      });
      return { rows, columns: remaining, destructive: true, summary: `Remove column(s): ${Array.from(drop).join(", ")}` };
    }

    case "filter_rows": {
      const logic = String(p.logic || "and");
      const conds = (p.conditions as { column: string; operator: string; value?: CellValue }[]) ?? [];
      rows = rows.filter((r) => {
        const checks = conds.map((c) => {
          const raw = r[c.column];
          const s = raw === null || raw === undefined ? "" : String(raw);
          const tv = c.value === null || c.value === undefined ? "" : String(c.value);
          switch (c.operator) {
            case "is_null": return isMissing(raw, true, false);
            case "is_not_null": return !isMissing(raw, true, false);
            case "eq": return s === tv;
            case "neq": return s !== tv;
            case "contains": return s.toLowerCase().includes(tv.toLowerCase());
            case "not_contains": return !s.toLowerCase().includes(tv.toLowerCase());
            case "starts_with": return s.toLowerCase().startsWith(tv.toLowerCase());
            case "ends_with": return s.toLowerCase().endsWith(tv.toLowerCase());
            case "gt": { const a = toNum(raw), b = toNum(c.value ?? null); return a !== null && b !== null ? a > b : s > tv; }
            case "gte": { const a = toNum(raw), b = toNum(c.value ?? null); return a !== null && b !== null ? a >= b : s >= tv; }
            case "lt": { const a = toNum(raw), b = toNum(c.value ?? null); return a !== null && b !== null ? a < b : s < tv; }
            case "lte": { const a = toNum(raw), b = toNum(c.value ?? null); return a !== null && b !== null ? a <= b : s <= tv; }
            default: return true;
          }
        });
        return logic === "or" ? checks.some(Boolean) : checks.every(Boolean);
      });
      return { rows, columns: cols, destructive: true, summary: `Filter rows (${conds.length} rule(s), ${logic.toUpperCase()})` };
    }

    case "sort_rows": {
      const keys = (p.keys as { column: string; direction: "asc" | "desc"; nulls?: "first" | "last" }[]) ?? [];
      rows.sort((a, b) => {
        for (const k of keys) {
          const av = a[k.column];
          const bv = b[k.column];
          const aNull = isMissing(av, true, false);
          const bNull = isMissing(bv, true, false);
          if (aNull !== bNull) {
            return (k.nulls ?? "last") === "first" ? (aNull ? -1 : 1) : aNull ? 1 : -1;
          }
          const an = toNum(av);
          const bn = toNum(bv);
          let cmp = 0;
          if (an !== null && bn !== null) cmp = an - bn;
          else cmp = String(av ?? "").localeCompare(String(bv ?? ""));
          if (cmp !== 0) return k.direction === "desc" ? -cmp : cmp;
        }
        return a.__row_id - b.__row_id;
      });
      return { rows, columns: cols, destructive: false, summary: `Sort by ${keys.map((k) => `${k.column} ${k.direction}`).join(", ")}` };
    }

    case "change_type": {
      const col = String(p.column);
      const t = String(p.target_type || "string");
      for (const r of rows) {
        const v = r[col];
        if (v === null || v === undefined || String(v).trim() === "") {
          r[col] = null;
          continue;
        }
        if (t === "string") r[col] = String(v);
        else if (t === "int64") { const n = toNum(v); r[col] = n !== null ? Math.trunc(n) : null; }
        else if (t === "float64") { r[col] = toNum(v); }
        else if (t === "boolean") {
          const l = String(v).trim().toLowerCase();
          r[col] = ["true", "yes", "1", "y", "t"].includes(l) ? true : ["false", "no", "0", "n", "f"].includes(l) ? false : null;
        }
      }
      return { rows, columns: cols, destructive: false, summary: `Cast '${col}' to ${t}` };
    }

    case "split_column": {
      const col = String(p.column);
      const delim = String(p.delimiter ?? ",");
      const rawOuts = Array.isArray(p.output_columns)
        ? (p.output_columns as string[])
        : String(p.output_columns || "").split(",").map((s) => s.trim()).filter(Boolean);
      const dropSource = Boolean(p.drop_source);
      const baseCols = dropSource ? cols.filter((c) => c !== col) : [...cols];
      const added: string[] = [];
      const finalOuts = rawOuts.map((o) => {
        const f = safeFlagName(o, [...baseCols, ...added]);
        added.push(f);
        return f;
      });
      rows.forEach((r) => {
        const parts = String(r[col] ?? "").split(delim);
        finalOuts.forEach((fc, idx) => {
          r[fc] = parts[idx]?.trim() || null;
        });
        if (dropSource) delete r[col];
      });
      return { rows, columns: [...baseCols, ...added], destructive: dropSource, summary: `Split '${col}' into ${finalOuts.join(", ")}` };
    }

    case "combine_columns": {
      const targetCols = (p.columns as string[]) ?? [];
      const sep = String(p.separator ?? " ");
      const outCol = safeFlagName(String(p.output_column || "combined"), cols);
      const skipNulls = p.skip_nulls !== false;
      rows.forEach((r) => {
        const parts = targetCols.map((c) => (r[c] === null || r[c] === undefined ? "" : String(r[c]).trim()));
        r[outCol] = (skipNulls ? parts.filter(Boolean) : parts).join(sep);
      });
      return { rows, columns: [...cols, outCol], destructive: false, summary: `Combine ${targetCols.join(" + ")} → ${outCol}` };
    }

    case "normalize_categories": {
      const col = String(p.column);
      const mapping = (p.mapping as Record<string, string>) ?? {};
      const caseSens = Boolean(p.case_sensitive);
      const lookup = new Map<string, string>();
      for (const [k, v] of Object.entries(mapping)) {
        lookup.set(caseSens ? k.trim() : k.trim().toLowerCase(), v);
      }
      rows.forEach((r) => {
        if (r[col] === null || r[col] === undefined) return;
        const key = caseSens ? String(r[col]).trim() : String(r[col]).trim().toLowerCase();
        if (lookup.has(key)) r[col] = lookup.get(key)!;
      });
      return { rows, columns: cols, destructive: false, summary: `Normalize ${Object.keys(mapping).length} category value(s) in '${col}'` };
    }

    case "flag_outliers": {
      const col = String(p.column);
      const method = String(p.method || "iqr");
      const k = Number(p.threshold ?? (method === "zscore" ? 3.0 : 1.5));
      const fc = safeFlagName(String(p.flag_column || `${col}_is_outlier`), cols);
      const nums = rows.map((r) => toNum(r[col])).filter((x): x is number => x !== null);
      const stats = computeNumericStats(nums);
      rows.forEach((r) => {
        const nv = toNum(r[col]);
        if (nv === null) { r[fc] = false; return; }
        if (method === "zscore") {
          r[fc] = stats.std && stats.std > 0 && stats.mean !== null ? Math.abs((nv - stats.mean) / stats.std) > k : false;
        } else {
          if (stats.q1 === null || stats.q3 === null) { r[fc] = false; return; }
          const iqr = stats.q3 - stats.q1;
          r[fc] = nv < stats.q1 - k * iqr || nv > stats.q3 + k * iqr;
        }
      });
      return { rows, columns: [...cols, fc], destructive: false, summary: `Flag outliers in '${col}' (${method}, k=${k})` };
    }

    case "normalize_phone": {
      const col = String(p.column);
      let cc = String(p.default_country_code || "+1").trim();
      if (!cc.startsWith("+")) cc = `+${cc.replace(/\D+/g, "")}`;
      const ccDigits = cc.replace(/\D+/g, "");
      const outFmt = String(p.output_format || "e164");
      rows.forEach((r) => {
        const v = r[col];
        if (v === null || v === undefined || String(v).trim() === "") return;
        const raw = String(v).trim();
        const digits = raw.replace(/\D+/g, "");
        if (!digits) { r[col] = null; return; }
        if (outFmt === "digits_only") r[col] = digits;
        else if (digits.length === 10) r[col] = `${cc}${digits}`;
        else if (raw.startsWith("+")) r[col] = `+${digits}`;
        else if (digits.length === 10 + ccDigits.length && digits.startsWith(ccDigits)) r[col] = `+${digits}`;
        else r[col] = `+${digits}`;
      });
      return { rows, columns: cols, destructive: false, summary: `Normalize phone numbers in '${col}' (${outFmt})` };
    }

    case "validate_email": {
      const col = String(p.column);
      const allowNull = p.allow_null !== false;
      const fc = safeFlagName(String(p.flag_column || `${col}_is_valid_email`), cols);
      rows.forEach((r) => {
        const v = r[col];
        if (isMissing(v, true, false)) r[fc] = allowNull;
        else r[fc] = EMAIL_RE.test(String(v).trim());
      });
      return { rows, columns: [...cols, fc], destructive: false, summary: `Validate emails in '${col}' → ${fc}` };
    }

    default:
      throw new Error(`Unsupported operation: ${op.operation}`);
  }
}

export interface StagedLocalPreview {
  rows: DataRow[];
  columns: string[];
  summary: PreviewSummary;
  plan_hash: string;
}

export async function previewLocalPlan(
  datasetId: string,
  version: LocalVersionRecord,
  operations: OperationCall[],
): Promise<StagedLocalPreview> {
  return timedOp(
    {
      category: "engine",
      name: `preview.${operations.length === 1 ? operations[0].operation : `chain_${operations.length}`}`,
      dataset_id: datasetId,
      rows_processed: version.rows.length,
    },
    async () => _previewLocalPlanInner(datasetId, version, operations),
  );
}

async function _previewLocalPlanInner(
  datasetId: string,
  version: LocalVersionRecord,
  operations: OperationCall[],
): Promise<StagedLocalPreview> {
  if (!operations.length) throw new Error("Add at least one operation to preview.");
  let currRows = version.rows;
  let currCols = version.columns;
  let anyDestructive = false;
  const warnings: string[] = [];
  const stepSummaries: PreviewSummary["step_summaries"] = [];

  for (let i = 0; i < operations.length; i++) {
    const before = currRows.length;
    const res = applySingleOperation(currRows, currCols, operations[i]);
    currRows = res.rows;
    currCols = res.columns;
    if (res.destructive) anyDestructive = true;
    if (before > 0 && currRows.length === 0) {
      warnings.push(`Step ${i + 1} (${operations[i].operation}) removed all rows.`);
    }
    stepSummaries.push({
      step: i + 1,
      operation: operations[i].operation,
      summary: res.summary,
      destructive: res.destructive,
      rows_before: before,
      rows_after: currRows.length,
    });
  }

  const beforeMap = new Map(version.rows.map((r) => [r.__row_id, r]));
  const afterMap = new Map(currRows.map((r) => [r.__row_id, r]));
  let affected = 0;
  beforeMap.forEach((b, rid) => {
    const a = afterMap.get(rid);
    if (!a) { affected++; return; }
    for (const col of new Set([...version.columns, ...currCols])) {
      if (String(b[col] ?? "__NULL__") !== String(a[col] ?? "__NULL__")) {
        affected++;
        return;
      }
    }
  });

  if (anyDestructive && currRows.length < version.rows.length) {
    warnings.push(
      `This plan removes ${version.rows.length - currRows.length} row(s) in the new version. You can undo anytime.`,
    );
  }

  const planHash = await computePlanHash(datasetId, version.id, operations);
  return {
    rows: currRows,
    columns: currCols,
    plan_hash: planHash,
    summary: {
      rows_before: version.rows.length,
      rows_after: currRows.length,
      rows_affected: affected,
      cols_before: version.columns.length,
      cols_after: currCols.length,
      columns_added: currCols.filter((c) => !version.columns.includes(c)),
      columns_removed: version.columns.filter((c) => !currCols.includes(c)),
      destructive: anyDestructive,
      warnings,
      sample_before: version.rows.slice(0, 12).map(({ __row_id: _, ...rest }) => rest),
      sample_after: currRows.slice(0, 12).map(({ __row_id: _, ...rest }) => rest),
      step_summaries: stepSummaries,
      plan_hash: planHash,
    },
  };
}

function summarizeDataset(ds: LocalDatasetRecord, ver: LocalVersionRecord, versionCount: number): DatasetSummary {
  return {
    id: ds.id,
    name: ds.name,
    processing_location: "local",
    original_filename: ds.original_filename,
    original_blob_sha256: ds.original_blob_sha256,
    head_version_id: ds.head_version_id,
    head_version_no: ver.version_no,
    version_count: versionCount,
    row_count: ver.rows.length,
    col_count: ver.columns.length,
    completeness_pct: ver.profile.completeness_pct,
    issue_count: ver.issues.length,
    schema: ver.schema,
    created_at: ds.created_at,
    updated_at: ds.updated_at,
  };
}

export async function listLocalDatasets(): Promise<DatasetSummary[]> {
  const db = getLocalDB();
  const datasets = await db.datasets.orderBy("updated_at").reverse().toArray();
  const out: DatasetSummary[] = [];
  for (const ds of datasets) {
    const ver = await db.versions.get(ds.head_version_id);
    if (!ver) continue;
    const count = await db.versions.where("dataset_id").equals(ds.id).count();
    out.push(summarizeDataset(ds, ver, count));
  }
  return out;
}

export async function createLocalDataset(
  parsed: LocalFileInspection,
  customName?: string,
  typeOverrides?: Record<string, CanonicalType>,
): Promise<DatasetSummary> {
  return timedOp(
    {
      category: "upload",
      name: "dataset.create_and_profile",
      rows_processed: parsed.rows.length,
      meta: { cols: parsed.raw_columns.length, format: parsed.format },
    },
    async () => _createLocalDatasetInner(parsed, customName, typeOverrides),
  );
}

async function _createLocalDatasetInner(
  parsed: LocalFileInspection,
  customName?: string,
  typeOverrides?: Record<string, CanonicalType>,
): Promise<DatasetSummary> {
  const db = getLocalDB();
  const now = new Date().toISOString();
  const dsId = uid();
  const v0Id = uid();
  const opId = uid();
  const schema: ColumnSchema[] = parsed.columns.map((c) => ({
    name: c.name,
    inferred_type: c.inferred_type,
    declared_type: typeOverrides?.[c.name] ?? c.inferred_type,
    confidence: c.confidence,
  }));
  const { profile, issues } = profileLocalTable(parsed.rows, parsed.raw_columns, schema);
  const ds: LocalDatasetRecord = {
    id: dsId,
    name: (customName || parsed.filename).trim(),
    original_filename: parsed.filename,
    original_blob_sha256: parsed.sha256,
    head_version_id: v0Id,
    schema,
    created_at: now,
    updated_at: now,
  };
  const ver0: LocalVersionRecord = {
    id: v0Id,
    dataset_id: dsId,
    parent_id: null,
    version_no: 0,
    rows: parsed.rows,
    columns: parsed.raw_columns,
    schema,
    profile,
    issues,
    operation_id: opId,
    label: `Imported ${parsed.filename}`,
    created_at: now,
  };
  await db.transaction("rw", db.datasets, db.versions, db.operations, async () => {
    await db.datasets.put(ds);
    await db.versions.put(ver0);
    await db.operations.put({
      id: opId,
      dataset_id: dsId,
      input_version_id: null,
      output_version_id: v0Id,
      op_name: "import",
      params: { filename: parsed.filename, format: parsed.format },
      plan_hash: null,
      rows_before: 0,
      rows_after: parsed.rows.length,
      rows_affected: parsed.rows.length,
      status: "committed",
      actor_type: "user",
      created_at: now,
    });
  });
  return summarizeDataset(ds, ver0, 1);
}

export async function getLocalDatasetBundle(datasetId: string): Promise<{
  summary: DatasetSummary;
  version: LocalVersionRecord;
  versions: DatasetVersionMeta[];
  history: OperationRecordMeta[];
} | null> {
  const db = getLocalDB();
  const ds = await db.datasets.get(datasetId);
  if (!ds) return null;
  const allVers = await db.versions.where("dataset_id").equals(datasetId).sortBy("version_no");
  const head = allVers.find((v) => v.id === ds.head_version_id) ?? allVers[allVers.length - 1];
  if (!head) return null;
  const ops = (await db.operations.where("dataset_id").equals(datasetId).toArray()).sort((a, b) =>
    b.created_at.localeCompare(a.created_at),
  );
  return {
    summary: summarizeDataset(ds, head, allVers.length),
    version: head,
    versions: allVers.map((v) => ({
      id: v.id,
      parent_id: v.parent_id,
      version_no: v.version_no,
      row_count: v.rows.length,
      col_count: v.columns.length,
      label: v.label,
      operation_id: v.operation_id,
      is_head: v.id === ds.head_version_id,
      created_at: v.created_at,
    })),
    history: ops,
  };
}

export async function commitApprovedLocalPlan(
  datasetId: string,
  inputVersionId: string,
  operations: OperationCall[],
  staged: StagedLocalPreview,
  channel: "ui" | "ai-confirmed" = "ui",
): Promise<LocalVersionRecord> {
  return timedOp(
    {
      category: "engine",
      name: `commit.${operations.length === 1 ? operations[0].operation : `chain_${operations.length}`}`,
      dataset_id: datasetId,
      rows_processed: staged.rows.length,
      meta: { channel, rows_affected: staged.summary.rows_affected, destructive: staged.summary.destructive },
    },
    async () => _commitApprovedLocalPlanInner(datasetId, inputVersionId, operations, staged, channel),
  );
}

async function _commitApprovedLocalPlanInner(
  datasetId: string,
  inputVersionId: string,
  operations: OperationCall[],
  staged: StagedLocalPreview,
  channel: "ui" | "ai-confirmed" = "ui",
): Promise<LocalVersionRecord> {
  const db = getLocalDB();
  const ds = await db.datasets.get(datasetId);
  if (!ds) throw new Error("Dataset not found.");
  if (ds.head_version_id !== inputVersionId) {
    throw new Error("stale_plan: Dataset changed after preview. Please run a fresh preview.");
  }
  const now = new Date().toISOString();
  const allVers = await db.versions.where("dataset_id").equals(datasetId).toArray();
  const nextNo = Math.max(0, ...allVers.map((v) => v.version_no)) + 1;
  const newVid = uid();
  const opId = uid();
  const schema: ColumnSchema[] = staged.columns.map((col) => {
    const inf = inferType(staged.rows.slice(0, 300).map((r) => r[col]));
    return { name: col, inferred_type: inf.type, declared_type: inf.type, confidence: Number(inf.confidence.toFixed(3)) };
  });
  const { profile, issues } = profileLocalTable(staged.rows, staged.columns, schema);
  const names = operations.map((o) => o.operation);
  const label = names.length <= 2 ? names.join(", ") : `${names[0]} (+${names.length - 1} steps)`;

  const newVer: LocalVersionRecord = {
    id: newVid,
    dataset_id: datasetId,
    parent_id: inputVersionId,
    version_no: nextNo,
    rows: staged.rows,
    columns: staged.columns,
    schema,
    profile,
    issues,
    operation_id: opId,
    label,
    created_at: now,
  };

  await db.transaction("rw", db.datasets, db.versions, db.operations, db.approvals, async () => {
    await db.approvals.put({
      id: uid(),
      dataset_id: datasetId,
      input_version_id: inputVersionId,
      plan_hash: staged.plan_hash,
      channel,
      created_at: now,
    });
    await db.versions.put(newVer);
    await db.operations.put({
      id: opId,
      dataset_id: datasetId,
      input_version_id: inputVersionId,
      output_version_id: newVid,
      op_name: label,
      params: { operations },
      plan_hash: staged.plan_hash,
      rows_before: staged.summary.rows_before,
      rows_after: staged.summary.rows_after,
      rows_affected: staged.summary.rows_affected,
      status: "committed",
      actor_type: channel === "ai-confirmed" ? "ai" : "user",
      created_at: now,
    });
    await db.datasets.update(datasetId, { head_version_id: newVid, schema, updated_at: now });
  });
  return newVer;
}

export async function navigateLocalVersion(datasetId: string, direction: "undo" | "redo" | string): Promise<LocalVersionRecord | null> {
  const db = getLocalDB();
  const ds = await db.datasets.get(datasetId);
  if (!ds) return null;
  const allVers = await db.versions.where("dataset_id").equals(datasetId).sortBy("version_no");
  const head = allVers.find((v) => v.id === ds.head_version_id);
  if (!head) return null;
  let target: LocalVersionRecord | undefined;
  if (direction === "undo") {
    target = head.parent_id ? allVers.find((v) => v.id === head.parent_id) : undefined;
  } else if (direction === "redo") {
    target = allVers.filter((v) => v.parent_id === head.id).sort((a, b) => b.version_no - a.version_no)[0];
  } else {
    target = allVers.find((v) => v.id === direction);
  }
  if (!target) return null;
  await db.datasets.update(datasetId, {
    head_version_id: target.id,
    schema: target.schema,
    updated_at: new Date().toISOString(),
  });
  return target;
}

export async function deleteLocalDataset(datasetId: string): Promise<void> {
  const db = getLocalDB();
  await db.transaction("rw", db.datasets, db.versions, db.operations, db.approvals, async () => {
    await db.datasets.delete(datasetId);
    await db.versions.where("dataset_id").equals(datasetId).delete();
    await db.operations.where("dataset_id").equals(datasetId).delete();
    await db.approvals.where("dataset_id").equals(datasetId).delete();
  });
}

export function compareLocalVersions(left: LocalVersionRecord, right: LocalVersionRecord, keyColumns: string[]): CompareResult {
  const warnings: string[] = [];
  const indexRows = (rows: DataRow[], label: string) => {
    const map = new Map<string, Record<string, CellValue>>();
    let dups = 0;
    for (const r of rows) {
      const k = keyColumns.map((c) => String(r[c] ?? "").trim()).join("\u001f");
      if (map.has(k)) dups++;
      const clean: Record<string, CellValue> = {};
      for (const [col, val] of Object.entries(r)) if (col !== "__row_id") clean[col] = val;
      map.set(k, clean);
    }
    if (dups > 0) warnings.push(`${label} has ${dups} duplicate key row(s); using last occurrence per key.`);
    return { map, dups };
  };
  const l = indexRows(left.rows, left.label);
  const r = indexRows(right.rows, right.label);
  const sharedCols = left.columns.filter((c) => right.columns.includes(c) && !keyColumns.includes(c));
  const added: Record<string, CellValue>[] = [];
  const removed: Record<string, CellValue>[] = [];
  const changed: CompareResult["changed_sample"] = [];
  const colCounts: Record<string, number> = {};

  r.map.forEach((rv, key) => {
    if (!l.map.has(key)) added.push(rv);
    else {
      const lv = l.map.get(key)!;
      const diffs: Record<string, { before: CellValue; after: CellValue }> = {};
      for (const col of sharedCols) {
        if (String(lv[col] ?? "") !== String(rv[col] ?? "")) {
          diffs[col] = { before: lv[col] ?? null, after: rv[col] ?? null };
          colCounts[col] = (colCounts[col] ?? 0) + 1;
        }
      }
      if (Object.keys(diffs).length > 0) {
        const keyParts = key.split("\u001f");
        const keyObj: Record<string, string> = {};
        keyColumns.forEach((kc, i) => (keyObj[kc] = keyParts[i]));
        changed.push({ key: keyObj, changes: diffs });
      }
    }
  });
  l.map.forEach((lv, key) => {
    if (!r.map.has(key)) removed.push(lv);
  });

  return {
    key_columns: keyColumns,
    left_rows: left.rows.length,
    right_rows: right.rows.length,
    left_duplicate_keys: l.dups,
    right_duplicate_keys: r.dups,
    added_count: added.length,
    removed_count: removed.length,
    changed_count: changed.length,
    unchanged_count: l.map.size - removed.length - changed.length,
    column_change_counts: colCounts,
    warnings,
    added_sample: added.slice(0, 100),
    removed_sample: removed.slice(0, 100),
    changed_sample: changed.slice(0, 100),
  };
}

export function analyzeLocalVersion(
  ver: LocalVersionRecord,
  kind: "group_by" | "histogram" | "correlation" | "box_plot" | "frequency",
  opts: { groupBy?: string; metric?: string; agg?: string; column?: string; bins?: number },
) {
  if (kind === "group_by" && opts.groupBy) {
    const groups = new Map<string, number[]>();
    const counts = new Map<string, number>();
    for (const r of ver.rows) {
      const label = r[opts.groupBy] === null || r[opts.groupBy] === undefined || String(r[opts.groupBy]).trim() === ""
        ? "(empty)"
        : String(r[opts.groupBy]);
      counts.set(label, (counts.get(label) ?? 0) + 1);
      if (opts.metric && opts.agg !== "count") {
        const nv = toNum(r[opts.metric]);
        if (nv !== null) {
          const arr = groups.get(label) ?? [];
          arr.push(nv);
          groups.set(label, arr);
        }
      }
    }
    const series = Array.from(counts.keys()).map((label) => {
      if (!opts.metric || opts.agg === "count") return { label, value: counts.get(label) ?? 0 };
      const vals = groups.get(label) ?? [];
      if (!vals.length) return { label, value: 0 };
      const st = computeNumericStats(vals);
      const val =
        opts.agg === "sum" ? vals.reduce((a, b) => a + b, 0)
        : opts.agg === "avg" ? st.mean ?? 0
        : opts.agg === "min" ? st.min ?? 0
        : opts.agg === "max" ? st.max ?? 0
        : st.median ?? 0;
      return { label, value: Number(val.toFixed(2)) };
    });
    return { kind, series: series.sort((a, b) => b.value - a.value).slice(0, 25) };
  }
  if (kind === "histogram" && opts.column) {
    const nums = ver.rows.map((r) => toNum(r[opts.column!])).filter((x): x is number => x !== null);
    if (!nums.length) return { kind, bins: [] };
    const bins = opts.bins ?? 10;
    const lo = Math.min(...nums), hi = Math.max(...nums);
    if (lo === hi) return { kind, bins: [{ range: `${lo}`, count: nums.length }] };
    const step = (hi - lo) / bins;
    const counts = Array(bins).fill(0);
    nums.forEach((v) => { counts[Math.min(bins - 1, Math.floor((v - lo) / step))]++; });
    return {
      kind,
      bins: counts.map((count, i) => ({
        range: `${(lo + i * step).toFixed(1)}–${(lo + (i + 1) * step).toFixed(1)}`,
        count,
      })),
    };
  }
  if (kind === "box_plot" && opts.column) {
    const nums = ver.rows.map((r) => toNum(r[opts.column!])).filter((x): x is number => x !== null);
    return { kind, stats: nums.length ? { ...computeNumericStats(nums), count: nums.length } : null };
  }
  if (kind === "frequency" && opts.column) {
    const map = new Map<string, number>();
    ver.rows.forEach((r) => {
      const k = r[opts.column!] === null || r[opts.column!] === undefined ? "(null)" : String(r[opts.column!]);
      map.set(k, (map.get(k) ?? 0) + 1);
    });
    return {
      kind,
      items: Array.from(map.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20)
        .map(([value, count]) => ({ value, count })),
    };
  }
  // correlation
  const numCols = ver.columns.filter((c) => ver.rows.map((r) => toNum(r[c])).filter((x) => x !== null).length >= 3);
  const pairs: { x: string; y: string; r: number | null }[] = [];
  for (let i = 0; i < numCols.length; i++) {
    for (let j = i; j < numCols.length; j++) {
      const xs: number[] = [], ys: number[] = [];
      for (const row of ver.rows) {
        const a = toNum(row[numCols[i]]), b = toNum(row[numCols[j]]);
        if (a !== null && b !== null) { xs.push(a); ys.push(b); }
      }
      if (xs.length < 2) { pairs.push({ x: numCols[i], y: numCols[j], r: null }); continue; }
      const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
      const my = ys.reduce((a, b) => a + b, 0) / ys.length;
      let num = 0, dx = 0, dy = 0;
      for (let k = 0; k < xs.length; k++) {
        num += (xs[k] - mx) * (ys[k] - my);
        dx += (xs[k] - mx) ** 2;
        dy += (ys[k] - my) ** 2;
      }
      const denom = Math.sqrt(dx * dy);
      pairs.push({ x: numCols[i], y: numCols[j], r: denom > 0 ? Number((num / denom).toFixed(4)) : null });
    }
  }
  return { kind: "correlation", columns: numCols, pairs };
}

export function triggerDownload(content: BlobPart, filename: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportLocalVersion(
  dsName: string,
  ver: LocalVersionRecord,
  format: "csv" | "xlsx" | "json" | "html_report",
  options?: { sanitizeFormulas?: boolean; utf8Bom?: boolean; history?: OperationRecordMeta[] },
) {
  const t0 = typeof performance !== "undefined" ? performance.now() : 0;
  const sanitize = options?.sanitizeFormulas !== false;
  const base = dsName.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9_-]+/g, "_") || "dataset";
  const fileBase = `${base}_v${ver.version_no}`;
  void recordTelemetry({
    category: "export",
    name: `export.${format}`,
    dataset_id: ver.dataset_id,
    status: "ok",
    duration_ms: typeof performance !== "undefined" ? performance.now() - t0 : 0,
    rows_processed: ver.rows.length,
    meta: { sanitize_formulas: sanitize },
  });

  if (format === "csv") {
    const data = ver.rows.map((r) => ver.columns.map((c) => sanitizeCellForExport(r[c], sanitize)));
    const csv = Papa.unparse({ fields: ver.columns, data });
    const body = options?.utf8Bom ? `\uFEFF${csv}` : csv;
    triggerDownload(body, `${fileBase}.csv`, "text/csv;charset=utf-8");
    return;
  }
  if (format === "json") {
    const clean = ver.rows.map((r) => {
      const obj: Record<string, CellValue> = {};
      ver.columns.forEach((c) => (obj[c] = r[c] ?? null));
      return obj;
    });
    triggerDownload(JSON.stringify(clean, null, 2), `${fileBase}.json`, "application/json;charset=utf-8");
    return;
  }
  if (format === "xlsx") {
    const aoa = [
      ver.columns.map((c) => sanitizeCellForExport(c, sanitize)),
      ...ver.rows.map((r) => ver.columns.map((c) => sanitizeCellForExport(r[c], sanitize))),
    ];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "SheetPilot");
    const bytes = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    triggerDownload(bytes, `${fileBase}.xlsx`, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    return;
  }

  // Self-contained Lighthouse-style printable HTML Data Health Scorecard (XSS-safe escaped)
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const health = computeHealthScore(ver.profile, ver.issues);
  const ringColor = health.overall >= 90 ? "#15803d" : health.overall >= 70 ? "#b45309" : "#b91c1c";
  const subCards = Object.values(health.subscores)
    .map(
      (s) => `<div class="sub"><div class="sub-top"><span>${esc(s.label)}</span><b>${s.score}</b></div><div class="bar"><i style="width:${s.score}%;background:${s.score >= 90 ? "#15803d" : s.score >= 70 ? "#b45309" : "#b91c1c"}"></i></div><p>${esc(s.detail)}</p></div>`,
    )
    .join("");
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><title>SheetPilot Health Scorecard — ${esc(dsName)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:980px;margin:40px auto;padding:0 24px;color:#0f172a;background:#f8fafc;line-height:1.5}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px;box-shadow:0 1px 3px rgba(15,23,42,.05);margin-bottom:20px}
.hero{display:flex;align-items:center;justify-content:space-between;gap:24px;flex-wrap:wrap}
.badge{display:inline-block;padding:4px 10px;border-radius:999px;background:#e6f4f2;color:#0f625c;font-size:12px;font-weight:600;margin-bottom:8px}
h1{font-size:28px;margin:0 0 4px;letter-spacing:-.02em}.meta{color:#64748b;font-size:13px}
.score-box{display:flex;align-items:center;gap:16px}.circle{width:88px;height:88px;border-radius:999px;border:7px solid ${ringColor};display:flex;flex-direction:column;align-items:center;justify-content:center;font-variant-numeric:tabular-nums}
.circle b{font-size:28px;line-height:1;color:${ringColor}}.circle span{font-size:11px;font-weight:700;color:#64748b}
.subs{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:24px}.sub{border:1px solid #e2e8f0;border-radius:12px;padding:14px;background:#f8fafc}
.sub-top{display:flex;justify-content:space-between;font-size:13px;margin-bottom:8px}.sub-top b{font-variant-numeric:tabular-nums}
.bar{height:6px;background:#e2e8f0;border-radius:999px;overflow:hidden}.bar i{display:block;height:100%;border-radius:999px}.sub p{margin:8px 0 0;font-size:11px;color:#64748b}
h2{font-size:16px;margin:0 0 12px;letter-spacing:-.01em}table{width:100%;border-collapse:collapse;font-size:13px}
th,td{padding:9px 10px;border-bottom:1px solid #e2e8f0;text-align:left;vertical-align:top}th{background:#f8fafc;color:#475569;font-weight:600}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:#f1f5f9;color:#334155}
footer{text-align:center;color:#94a3b8;font-size:12px;margin-top:24px}@media(max-width:700px){.subs{grid-template-columns:repeat(2,1fr)}}@media print{body{background:#fff;margin:0}}</style></head>
<body><div class="card"><div class="hero"><div><span class="badge">SheetPilot Data Health Scorecard</span><h1>${esc(dsName)}</h1><div class="meta">Version v${ver.version_no} · ${ver.profile.row_count.toLocaleString()} rows × ${ver.profile.col_count} columns · Generated ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC</div></div>
<div class="score-box"><div class="circle"><b>${health.overall}</b><span>GRADE ${health.grade}</span></div></div></div><div class="subs">${subCards}</div></div>
<div class="card"><h2>Column Profile</h2><table><thead><tr><th>Column</th><th>Type</th><th>Completeness</th><th>Missing</th><th>Distinct</th></tr></thead><tbody>${ver.profile.columns.map((c) => `<tr><td><b>${esc(c.name)}</b></td><td><span class="pill">${esc(c.declared_type)}</span></td><td>${c.completeness_pct}%</td><td>${c.missing_total}</td><td>${c.distinct_count}</td></tr>`).join("")}</tbody></table></div>
<div class="card"><h2>Detected Quality Findings (${ver.issues.length})</h2><table><thead><tr><th>Rule</th><th>Column</th><th>Count</th><th>Summary</th><th>Method</th></tr></thead><tbody>${ver.issues.length ? ver.issues.map((i) => `<tr><td><span class="pill">${esc(i.rule)}</span></td><td>${esc(i.column)}</td><td>${i.count}</td><td>${esc(i.summary)}</td><td>${esc(i.method)}</td></tr>`).join("") : `<tr><td colspan="5">All data-quality checks passed cleanly.</td></tr>`}</tbody></table></div>
<div class="card"><h2>Transformation Audit Trail</h2><table><thead><tr><th>Operation</th><th>Rows</th><th>Affected</th><th>Actor</th></tr></thead><tbody>${(options?.history ?? []).map((h) => `<tr><td><b>${esc(h.op_name)}</b></td><td>${h.rows_before} → ${h.rows_after}</td><td>${h.rows_affected}</td><td>${esc(h.actor_type)}</td></tr>`).join("")}</tbody></table></div>
<footer>Generated deterministically by SheetPilot · Detection never alters source data · Original bytes preserved &amp; reversible.</footer></body></html>`;
  triggerDownload(html, `${fileBase}_health_report.html`, "text/html;charset=utf-8");
}

export async function listLocalWorkflows(): Promise<SavedWorkflow[]> {
  return getLocalDB().workflows.orderBy("created_at").reverse().toArray();
}

export async function saveLocalWorkflow(
  name: string,
  description: string,
  operations: OperationCall[],
  requiredColumns: string[],
): Promise<SavedWorkflow> {
  const wf: SavedWorkflow = {
    id: uid(),
    name: name.trim(),
    description: description.trim(),
    operations,
    required_columns: requiredColumns,
    created_at: new Date().toISOString(),
  };
  await getLocalDB().workflows.put(wf);
  return wf;
}

export async function deleteLocalWorkflow(id: string): Promise<void> {
  await getLocalDB().workflows.delete(id);
}

/** Strict read-only local query evaluator supporting SELECT cols FROM dataset [WHERE col op val] [LIMIT n] */
export function runLocalReadonlyQuery(
  ver: LocalVersionRecord,
  sql: string,
): { columns: string[]; rows: Record<string, CellValue>[]; row_count: number; truncated: boolean } {
  const cleaned = sql.trim().replace(/;+\s*$/, "").trim();
  if (!cleaned) throw new Error("Enter a SELECT query.");
  if (cleaned.includes(";")) throw new Error("Only a single SELECT statement is allowed.");
  if (!/^select\b/i.test(cleaned)) throw new Error("Query panel is strictly read-only (SELECT only).");
  if (/\b(insert|update|delete|drop|alter|create|truncate|copy|attach)\b/i.test(cleaned)) {
    throw new Error("Disallowed keyword detected. Write and DDL queries are blocked.");
  }
  const m = /^select\s+([\s\S]+?)\s+from\s+dataset(?:\s+where\s+([\s\S]+?))?(?:\s+limit\s+(\d+))?$/i.exec(cleaned);
  if (!m) {
    throw new Error("Local Query syntax: SELECT col1, col2 FROM dataset [WHERE col = 'value'] [LIMIT 100]. Connect Hosted Mode for full DuckDB SQL.");
  }
  const rawSelect = m[1].trim();
  const rawWhere = m[2]?.trim();
  const limit = Math.min(Math.max(1, Number(m[3] || 200)), 1000);

  let filtered = ver.rows;
  if (rawWhere) {
    const wm = /^"?([A-Za-z0-9_.\s]+?)"?\s*(=|!=|>|>=|<|<=|like)\s*('([^']*)'|[\d.\-]+)$/i.exec(rawWhere);
    if (!wm) throw new Error("Simple WHERE syntax: column = 'value' or column > 100.");
    const [, colRaw, op, fullVal, quotedVal] = wm;
    const col = colRaw.trim();
    if (!ver.columns.includes(col)) throw new Error(`Column '${col}' does not exist.`);
    const target = quotedVal !== undefined ? quotedVal : fullVal;
    const targetNum = toNum(target);
    filtered = filtered.filter((r) => {
      const cell = r[col];
      const s = String(cell ?? "");
      const cn = toNum(cell);
      switch (op.toLowerCase()) {
        case "=": return s === target;
        case "!=": return s !== target;
        case ">": return cn !== null && targetNum !== null ? cn > targetNum : s > target;
        case ">=": return cn !== null && targetNum !== null ? cn >= targetNum : s >= target;
        case "<": return cn !== null && targetNum !== null ? cn < targetNum : s < target;
        case "<=": return cn !== null && targetNum !== null ? cn <= targetNum : s <= target;
        case "like": return s.toLowerCase().includes(target.replace(/%/g, "").toLowerCase());
        default: return true;
      }
    });
  }

  const outCols =
    rawSelect === "*"
      ? ver.columns
      : rawSelect
          .split(",")
          .map((s) => s.trim().replace(/^"|"$/g, ""))
          .filter(Boolean);
  for (const c of outCols) {
    if (!ver.columns.includes(c)) throw new Error(`Column '${c}' does not exist.`);
  }
  const sliced = filtered.slice(0, limit).map((r) => {
    const obj: Record<string, CellValue> = {};
    outCols.forEach((c) => (obj[c] = r[c] ?? null));
    return obj;
  });
  return { columns: outCols, rows: sliced, row_count: sliced.length, truncated: filtered.length > limit };
}

export async function createJoinedLocalDataset(
  left: LocalVersionRecord,
  right: LocalVersionRecord,
  leftKey: string,
  rightKey: string,
  joinType: "inner" | "left",
  outputName: string,
): Promise<{ summary: DatasetSummary; warnings: string[] }> {
  const rIndex = new Map<string, DataRow[]>();
  let rDups = 0;
  for (const r of right.rows) {
    const k = String(r[rightKey] ?? "").trim();
    const list = rIndex.get(k) ?? [];
    if (list.length > 0) rDups++;
    list.push(r);
    rIndex.set(k, list);
  }
  const warnings: string[] = [];
  if (rDups > 0) warnings.push(`Right dataset has ${rDups} duplicate key(s) in '${rightKey}' — row multiplication occurred.`);

  const outCols = [...left.columns];
  const rightMap: { src: string; dst: string }[] = [];
  for (const c of right.columns) {
    if (c === rightKey && rightKey === leftKey) continue;
    const dst = outCols.includes(c) ? `${c}_right` : c;
    outCols.push(dst);
    rightMap.push({ src: c, dst });
  }
  const outRows: DataRow[] = [];
  let rowId = 1;
  for (const l of left.rows) {
    const k = String(l[leftKey] ?? "").trim();
    const matches = rIndex.get(k);
    if (matches && matches.length > 0) {
      for (const m of matches) {
        const nr = { __row_id: rowId++ } as DataRow;
        left.columns.forEach((c) => (nr[c] = l[c] ?? null));
        rightMap.forEach(({ src, dst }) => (nr[dst] = m[src] ?? null));
        outRows.push(nr);
      }
    } else if (joinType === "left") {
      const nr = { __row_id: rowId++ } as DataRow;
      left.columns.forEach((c) => (nr[c] = l[c] ?? null));
      rightMap.forEach(({ dst }) => (nr[dst] = null));
      outRows.push(nr);
    }
  }
  const parsed: LocalFileInspection = {
    filename: `${outputName}.csv`,
    format: "csv",
    sha256: await sha256Hex(`${left.id}:${right.id}:${joinType}`),
    size_bytes: 0,
    sheets: [],
    columns: outCols.map((name) => {
      const inf = inferType(outRows.slice(0, 300).map((r) => r[name]));
      return { name, inferred_type: inf.type, confidence: Number(inf.confidence.toFixed(3)) };
    }),
    rows: outRows,
    raw_columns: outCols,
    warnings,
  };
  const summary = await createLocalDataset(parsed, outputName);
  return { summary, warnings };
}

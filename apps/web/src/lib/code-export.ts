/**
 * Reproducible Pipeline Code Export (DuckDB SQL & Python script)
 * + Deterministic "Safe Auto-Plan" generator (zero AI required).
 */

import type { OperationCall, OperationRecordMeta, QualityIssue } from "./types";

function qIdent(col: string): string {
  return `"${col.replace(/"/g, '""')}"`;
}

function qLit(val: unknown): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
  if (typeof val === "number") return String(val);
  return `'${String(val).replace(/'/g, "''")}'`;
}

/** Extract ordered OperationCall[] from committed version history (excluding import). */
export function extractOperationPipeline(history: OperationRecordMeta[]): OperationCall[] {
  const ordered = [...history].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const ops: OperationCall[] = [];
  for (const rec of ordered) {
    if (rec.op_name === "import") continue;
    const raw = rec.params as { operations?: OperationCall[] };
    if (Array.isArray(raw?.operations)) {
      ops.push(...raw.operations);
    }
  }
  return ops;
}

function opToDuckDBSql(op: OperationCall, src: string): string {
  const p = op.params;
  switch (op.operation) {
    case "remove_duplicates": {
      const cols = ((p.columns as string[]) ?? []).map((c) => {
        let e = `CAST(${qIdent(c)} AS VARCHAR)`;
        if (p.trim) e = `TRIM(${e})`;
        if (p.case_sensitive === false) e = `LOWER(${e})`;
        return `COALESCE(${e}, '__NULL__')`;
      });
      const keep = String(p.keep ?? "first");
      if (keep === "none") {
        return `SELECT * EXCLUDE (__cnt) FROM (SELECT *, COUNT(*) OVER (PARTITION BY ${cols.join(", ")}) AS __cnt FROM ${src}) WHERE __cnt = 1 ORDER BY __row_id;`;
      }
      const dir = keep === "last" ? "DESC" : "ASC";
      return `SELECT * EXCLUDE (__rn) FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY ${cols.join(", ")} ORDER BY __row_id ${dir}) AS __rn FROM ${src}) WHERE __rn = 1 ORDER BY __row_id;`;
    }
    case "flag_duplicates": {
      const cols = ((p.columns as string[]) ?? []).map((c) => `LOWER(TRIM(CAST(${qIdent(c)} AS VARCHAR)))`);
      const fc = qIdent(String(p.flag_column || "is_duplicate"));
      return `SELECT * EXCLUDE (__cnt), (__cnt > 1) AS ${fc} FROM (SELECT *, COUNT(*) OVER (PARTITION BY ${cols.join(", ")}) AS __cnt FROM ${src}) ORDER BY __row_id;`;
    }
    case "normalize_text": {
      const cols = (p.columns as string[]) ?? [];
      const replaces = cols.map((c) => {
        let e = `CAST(${qIdent(c)} AS VARCHAR)`;
        if (p.collapse_spaces !== false) e = `REGEXP_REPLACE(${e}, '\\s+', ' ', 'g')`;
        if (p.trim !== false) e = `TRIM(${e})`;
        if (p.case === "lower") e = `LOWER(${e})`;
        if (p.case === "upper") e = `UPPER(${e})`;
        return `${e} AS ${qIdent(c)}`;
      });
      return `SELECT * REPLACE (${replaces.join(", ")}) FROM ${src} ORDER BY __row_id;`;
    }
    case "normalize_phone": {
      const c = String(p.column);
      const cc = String(p.default_country_code || "+1");
      const digits = `REGEXP_REPLACE(CAST(${qIdent(c)} AS VARCHAR), '[^0-9]', '', 'g')`;
      const expr =
        p.output_format === "digits_only"
          ? digits
          : `CASE WHEN LENGTH(${digits}) = 10 THEN ${qLit(cc)} || ${digits} ELSE '+' || ${digits} END`;
      return `SELECT * REPLACE (${expr} AS ${qIdent(c)}) FROM ${src} ORDER BY __row_id;`;
    }
    case "validate_email": {
      const c = String(p.column);
      const fc = qIdent(String(p.flag_column || `${c}_is_valid_email`));
      return `SELECT *, (${qIdent(c)} IS NULL OR TRIM(${qIdent(c)}) = '' OR REGEXP_FULL_MATCH(TRIM(${qIdent(c)}), '^[A-Za-z0-9._%+\\-]+@[A-Za-z0-9.\\-]+\\.[A-Za-z]{2,}$')) AS ${fc} FROM ${src} ORDER BY __row_id;`;
    }
    case "normalize_categories": {
      const c = String(p.column);
      const map = (p.mapping as Record<string, string>) ?? {};
      const whens = Object.entries(map)
        .map(([k, v]) => `WHEN LOWER(TRIM(CAST(${qIdent(c)} AS VARCHAR))) = LOWER(${qLit(k)}) THEN ${qLit(v)}`)
        .join(" ");
      return `SELECT * REPLACE (CASE ${whens} ELSE ${qIdent(c)} END AS ${qIdent(c)}) FROM ${src} ORDER BY __row_id;`;
    }
    case "remove_columns": {
      const cols = ((p.columns as string[]) ?? []).map(qIdent).join(", ");
      return `SELECT * EXCLUDE (${cols}) FROM ${src} ORDER BY __row_id;`;
    }
    case "rename_columns": {
      const map = (p.mapping as Record<string, string>) ?? {};
      const renames = Object.entries(map)
        .map(([k, v]) => `${qIdent(k)} AS ${qIdent(v)}`)
        .join(", ");
      return `-- Rename mapping: ${renames}\nSELECT * FROM ${src} ORDER BY __row_id;`;
    }
    case "handle_missing": {
      const cols = (p.columns as string[]) ?? [];
      if (p.strategy === "drop_rows") {
        const cond = cols.map((c) => `(${qIdent(c)} IS NULL OR TRIM(CAST(${qIdent(c)} AS VARCHAR)) = '')`).join(" OR ");
        return `SELECT * FROM ${src} WHERE NOT (${cond}) ORDER BY __row_id;`;
      }
      if (p.strategy === "flag") {
        const flags = cols
          .map((c) => `(${qIdent(c)} IS NULL OR TRIM(CAST(${qIdent(c)} AS VARCHAR)) = '') AS ${qIdent(`${c}_is_missing`)}`)
          .join(", ");
        return `SELECT *, ${flags} FROM ${src} ORDER BY __row_id;`;
      }
      const repls = cols
        .map((c) => `COALESCE(NULLIF(TRIM(CAST(${qIdent(c)} AS VARCHAR)), ''), ${qLit(p.fill_value ?? "")}) AS ${qIdent(c)}`)
        .join(", ");
      return `SELECT * REPLACE (${repls}) FROM ${src} ORDER BY __row_id;`;
    }
    case "flag_outliers": {
      const c = String(p.column);
      const k = Number(p.threshold ?? 1.5);
      const fc = qIdent(String(p.flag_column || `${c}_is_outlier`));
      return `WITH s AS (SELECT QUANTILE_CONT(TRY_CAST(${qIdent(c)} AS DOUBLE), 0.25) AS q1, QUANTILE_CONT(TRY_CAST(${qIdent(c)} AS DOUBLE), 0.75) AS q3 FROM ${src}) SELECT ${src}.*, (TRY_CAST(${qIdent(c)} AS DOUBLE) < s.q1 - ${k}*(s.q3-s.q1) OR TRY_CAST(${qIdent(c)} AS DOUBLE) > s.q3 + ${k}*(s.q3-s.q1)) AS ${fc} FROM ${src} CROSS JOIN s ORDER BY ${src}.__row_id;`;
    }
    default:
      return `-- Step: ${op.operation} params=${JSON.stringify(p)}\nSELECT * FROM ${src} ORDER BY __row_id;`;
  }
}

export function generateDuckDBSqlScript(
  datasetName: string,
  originalFilename: string,
  ops: OperationCall[],
): string {
  const header = [
    `-- ==============================================================`,
    `-- SheetPilot Reproducible DuckDB Pipeline`,
    `-- Dataset: ${datasetName}`,
    `-- Generated: ${new Date().toISOString()}`,
    `-- Steps: ${ops.length} deterministic transformation(s)`,
    `-- ==============================================================`,
    ``,
    `CREATE OR REPLACE TABLE step_0 AS`,
    `SELECT ROW_NUMBER() OVER () AS __row_id, *`,
    `FROM read_csv_auto(${qLit(originalFilename)});`,
    ``,
  ];

  const body = ops.map((op, idx) => {
    const prev = `step_${idx}`;
    const curr = `step_${idx + 1}`;
    return [
      `-- Step ${idx + 1}: ${op.operation}`,
      `CREATE OR REPLACE TABLE ${curr} AS`,
      opToDuckDBSql(op, prev),
      ``,
    ].join("\n");
  });

  const finalTable = `step_${ops.length}`;
  const footer = [
    `-- Export cleaned result (without internal __row_id)`,
    `COPY (SELECT * EXCLUDE (__row_id) FROM ${finalTable} ORDER BY __row_id)`,
    `TO 'cleaned_${originalFilename.replace(/\.[^.]+$/, "")}.csv' (HEADER, DELIMITER ',');`,
  ];

  return [...header, ...body, ...footer].join("\n");
}

export function generatePythonPipelineScript(
  datasetName: string,
  originalFilename: string,
  ops: OperationCall[],
): string {
  const opsJson = JSON.stringify(ops, null, 2);
  return `"""
SheetPilot Reproducible Python Pipeline
Dataset: ${datasetName}
Generated: ${new Date().toISOString()}

Run locally using SheetPilot's exact deterministic DuckDB engine:
    pip install sheetpilot
    python clean_pipeline.py
"""

from pathlib import Path
from services.processing import ingest_bytes, execute_plan_preview, export_table

INPUT_FILE = Path(${JSON.stringify(originalFilename)})
OUTPUT_FILE = Path(${JSON.stringify(`cleaned_${originalFilename.replace(/\.[^.]+$/, "")}.csv`)})

OPERATIONS = ${opsJson}


def main() -> None:
    raw = INPUT_FILE.read_bytes()
    parsed = ingest_bytes(INPUT_FILE.name, raw)
    print(f"Loaded {parsed.row_count:,} rows x {parsed.col_count} cols from {INPUT_FILE}")

    if not OPERATIONS:
        print("No transformations recorded — exporting canonical snapshot.")
        out_table = parsed.table
    else:
        result = execute_plan_preview(parsed.table, OPERATIONS)
        print(
            f"Applied {len(OPERATIONS)} step(s): "
            f"{result.rows_before:,} -> {result.rows_after:,} rows "
            f"({result.rows_affected:,} affected)"
        )
        out_table = result.output_table

    data, _, _ = export_table(out_table, "csv", sanitize_formulas=True)
    OUTPUT_FILE.write_bytes(data)
    print(f"Wrote formula-safe output to {OUTPUT_FILE}")


if __name__ == "__main__":
    main()
`;
}

export interface AutoPlanStep {
  id: string;
  issueRule: string;
  column: string;
  label: string;
  rationale: string;
  destructive: boolean;
  call: OperationCall;
  enabled: boolean;
}

/**
 * Deterministic Safe Auto-Plan (zero AI needed!).
 * Proposes strictly NON-DESTRUCTIVE cleaning & flagging steps based on
 * detected quality issues so users can review once and clean in 2 clicks.
 */
export function buildSafeAutoPlan(issues: QualityIssue[]): AutoPlanStep[] {
  const steps: AutoPlanStep[] = [];
  const seenWs = new Set<string>();

  for (const issue of issues) {
    if (issue.rule === "WHITESPACE") {
      seenWs.add(issue.column);
      steps.push({
        id: issue.id,
        issueRule: issue.rule,
        column: issue.column,
        label: `Trim & collapse spaces in '${issue.column}'`,
        rationale: issue.summary,
        destructive: false,
        enabled: true,
        call: {
          operation: "normalize_text",
          params: { columns: [issue.column], trim: true, collapse_spaces: true, case: "unchanged" },
        },
      });
    } else if (issue.rule === "CATEGORY_VARIANTS") {
      steps.push({
        id: issue.id,
        issueRule: issue.rule,
        column: issue.column,
        label: `Standardize category variants in '${issue.column}'`,
        rationale: issue.summary,
        destructive: false,
        enabled: true,
        call: {
          operation: issue.suggested_operation,
          params: issue.suggested_params,
        },
      });
    } else if (issue.rule === "PHONE_INVALID") {
      steps.push({
        id: issue.id,
        issueRule: issue.rule,
        column: issue.column,
        label: `Normalize phone format in '${issue.column}' (E.164)`,
        rationale: issue.summary,
        destructive: false,
        enabled: true,
        call: {
          operation: "normalize_phone",
          params: { column: issue.column, default_country_code: "+1", output_format: "e164" },
        },
      });
    } else if (issue.rule === "EMAIL_INVALID") {
      steps.push({
        id: issue.id,
        issueRule: issue.rule,
        column: issue.column,
        label: `Flag invalid emails in '${issue.column}' (keeps originals)`,
        rationale: issue.summary,
        destructive: false,
        enabled: true,
        call: {
          operation: "validate_email",
          params: { column: issue.column, allow_null: true },
        },
      });
    } else if (issue.rule === "DUP_KEY") {
      steps.push({
        id: issue.id,
        issueRule: issue.rule,
        column: issue.column,
        label: `Flag duplicate keys on '${issue.column}' (no deletion)`,
        rationale: issue.summary,
        destructive: false,
        enabled: true,
        call: {
          operation: "flag_duplicates",
          params: {
            columns: [issue.column],
            flag_column: `${issue.column}_is_dup`,
            trim: true,
            case_sensitive: false,
          },
        },
      });
    } else if (issue.rule === "DATE_AMBIG") {
      steps.push({
        id: issue.id,
        issueRule: issue.rule,
        column: issue.column,
        label: `Standardize dates in '${issue.column}' to ISO YYYY-MM-DD (flag errors)`,
        rationale: issue.summary,
        destructive: false,
        enabled: false, // unchecked by default because ambiguous DD/MM vs MM/DD merits explicit user choice
        call: {
          operation: "normalize_dates",
          params: {
            columns: [issue.column],
            source_formats: ["%Y-%m-%d", "%d/%m/%Y", "%m/%d/%Y"],
            target_format: "%Y-%m-%d",
            on_error: "flag",
          },
        },
      });
    } else if (issue.rule === "OUTLIER") {
      steps.push({
        id: issue.id,
        issueRule: issue.rule,
        column: issue.column,
        label: `Flag statistical outliers in '${issue.column}' (IQR)`,
        rationale: issue.summary,
        destructive: false,
        enabled: true,
        call: {
          operation: "flag_outliers",
          params: { column: issue.column, method: "iqr", threshold: 1.5 },
        },
      });
    } else if (issue.rule === "MISSING" && !seenWs.has(issue.column)) {
      steps.push({
        id: issue.id,
        issueRule: issue.rule,
        column: issue.column,
        label: `Flag missing values in '${issue.column}'`,
        rationale: issue.summary,
        destructive: false,
        enabled: false, // optional non-destructive flag
        call: {
          operation: "handle_missing",
          params: {
            columns: [issue.column],
            strategy: "flag",
            treat_empty_as_missing: true,
            treat_sentinels_as_missing: true,
          },
        },
      });
    }
  }
  return steps;
}

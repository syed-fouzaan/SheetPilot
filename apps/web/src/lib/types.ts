export type ProcessingLocation = "local" | "hosted";
export type CanonicalType = "string" | "int64" | "float64" | "boolean" | "date";
export type CellValue = string | number | boolean | null;
export type DataRow = Record<string, CellValue> & { __row_id: number };

export interface ColumnSchema {
  name: string;
  inferred_type: CanonicalType;
  declared_type: CanonicalType;
  confidence: number;
  storage_type?: string;
}

export interface NumericStats {
  min: number | null;
  max: number | null;
  mean: number | null;
  median: number | null;
  std: number | null;
  q1: number | null;
  q3: number | null;
}

export interface ColumnProfile {
  name: string;
  storage_type: string;
  inferred_type: string;
  declared_type: string;
  confidence: number;
  total_rows: number;
  null_count: number;
  empty_count: number;
  whitespace_only_count: number;
  sentinel_count: number;
  missing_total: number;
  completeness_pct: number;
  distinct_count: number;
  duplicate_values_count: number;
  numeric_stats: NumericStats | null;
  text_stats: { min_length: number; max_length: number; avg_length: number } | null;
  date_formats: Record<string, number>;
  top_values: { value: string; count: number }[];
}

export interface DatasetProfile {
  row_count: number;
  col_count: number;
  completeness_pct: number;
  exact_duplicate_count: number;
  issue_count: number;
  columns: ColumnProfile[];
  sampled: boolean;
  sample_size: number;
}

export interface QualityIssue {
  id: string;
  rule: string;
  severity: "high" | "warning" | "info";
  column: string;
  count: number;
  summary: string;
  method: string;
  row_refs: number[];
  suggested_operation: string;
  suggested_params: Record<string, unknown>;
}

export interface DatasetSummary {
  id: string;
  name: string;
  processing_location: ProcessingLocation;
  original_filename: string;
  original_blob_sha256: string;
  head_version_id: string;
  head_version_no: number;
  version_count: number;
  row_count: number;
  col_count: number;
  completeness_pct: number;
  issue_count: number;
  schema: ColumnSchema[];
  created_at: string;
  updated_at: string;
}

export interface DatasetVersionMeta {
  id: string;
  parent_id: string | null;
  version_no: number;
  row_count: number;
  col_count: number;
  label: string;
  operation_id: string | null;
  is_head: boolean;
  created_at: string;
}

export interface OperationRecordMeta {
  id: string;
  input_version_id: string | null;
  output_version_id: string;
  op_name: string;
  params: Record<string, unknown>;
  plan_hash: string | null;
  rows_before: number;
  rows_after: number;
  rows_affected: number;
  status: string;
  actor_type: string;
  created_at: string;
}

export interface OperationCall {
  operation: string;
  params: Record<string, unknown>;
}

export interface OperationFieldHint {
  name: string;
  label: string;
  widget: string;
  options?: { value: string; label: string }[];
  show_when?: Record<string, unknown>;
}

export interface OperationSpec {
  name: string;
  version: string;
  category: "cleaning" | "transform";
  release: string;
  title: string;
  description: string;
  destructive: boolean;
  destructive_when?: Record<string, unknown>;
  reversible: boolean;
  params_schema: Record<string, unknown>;
  semantic_validators: string[];
  ui_hints: {
    icon: string;
    fields: OperationFieldHint[];
  };
  examples: Record<string, unknown>[];
}

export interface PreviewSummary {
  rows_before: number;
  rows_after: number;
  rows_affected: number;
  cols_before: number;
  cols_after: number;
  columns_added: string[];
  columns_removed: string[];
  destructive: boolean;
  warnings: string[];
  sample_before: Record<string, CellValue>[];
  sample_after: Record<string, CellValue>[];
  step_summaries: {
    step: number;
    operation: string;
    summary: string;
    destructive: boolean;
    rows_before: number;
    rows_after: number;
  }[];
  plan_hash?: string;
}

export interface SavedWorkflow {
  id: string;
  name: string;
  description: string;
  operations: OperationCall[];
  required_columns: string[];
  created_at: string;
}

export interface CompareResult {
  key_columns: string[];
  left_rows: number;
  right_rows: number;
  left_duplicate_keys: number;
  right_duplicate_keys: number;
  added_count: number;
  removed_count: number;
  changed_count: number;
  unchanged_count: number;
  column_change_counts: Record<string, number>;
  warnings: string[];
  added_sample: Record<string, CellValue>[];
  removed_sample: Record<string, CellValue>[];
  changed_sample: {
    key: Record<string, string>;
    changes: Record<string, { before: CellValue; after: CellValue }>;
  }[];
}

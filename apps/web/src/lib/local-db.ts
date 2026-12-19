import Dexie, { type Table } from "dexie";
import type {
  ColumnSchema,
  DataRow,
  DatasetProfile,
  OperationRecordMeta,
  QualityIssue,
  SavedWorkflow,
} from "./types";

export interface LocalDatasetRecord {
  id: string;
  name: string;
  original_filename: string;
  original_blob_sha256: string;
  head_version_id: string;
  schema: ColumnSchema[];
  created_at: string;
  updated_at: string;
}

export interface LocalVersionRecord {
  id: string;
  dataset_id: string;
  parent_id: string | null;
  version_no: number;
  rows: DataRow[];
  columns: string[];
  schema: ColumnSchema[];
  profile: DatasetProfile;
  issues: QualityIssue[];
  operation_id: string | null;
  label: string;
  created_at: string;
}

export interface LocalOperationRecord extends OperationRecordMeta {
  dataset_id: string;
}

export interface LocalApprovalRecord {
  id: string;
  dataset_id: string;
  input_version_id: string;
  plan_hash: string;
  channel: "ui" | "ai-confirmed";
  created_at: string;
}

export type TelemetryCategory = "engine" | "ai" | "upload" | "export" | "eval" | "security";
export type TelemetryStatus = "ok" | "error" | "blocked";

export interface TelemetryEvent {
  id: string;
  ts: string;
  category: TelemetryCategory;
  name: string;
  status: TelemetryStatus;
  duration_ms: number;
  dataset_id?: string;
  model?: string;
  payload_level?: number;
  tokens_in?: number;
  tokens_out?: number;
  cost_usd?: number;
  rows_processed?: number;
  error_message?: string;
  meta?: Record<string, string | number | boolean | null>;
}

export interface EvalCaseResult {
  id: string;
  category: string;
  passed: boolean;
  duration_ms: number;
  expected: string;
  actual: string;
  error?: string;
}

export interface EvalRunRecord {
  id: string;
  ts: string;
  total: number;
  passed: number;
  failed: number;
  duration_ms: number;
  pass_rate_pct: number;
  results: EvalCaseResult[];
}

class SheetPilotDB extends Dexie {
  datasets!: Table<LocalDatasetRecord, string>;
  versions!: Table<LocalVersionRecord, string>;
  operations!: Table<LocalOperationRecord, string>;
  workflows!: Table<SavedWorkflow, string>;
  approvals!: Table<LocalApprovalRecord, string>;
  telemetry!: Table<TelemetryEvent, string>;
  evalRuns!: Table<EvalRunRecord, string>;

  constructor() {
    super("sheetpilot_local_v1");
    this.version(1).stores({
      datasets: "id, updated_at, name",
      versions: "id, dataset_id, parent_id, version_no",
      operations: "id, dataset_id, created_at",
      workflows: "id, created_at",
      approvals: "id, dataset_id, plan_hash",
    });
    this.version(2).stores({
      datasets: "id, updated_at, name",
      versions: "id, dataset_id, parent_id, version_no",
      operations: "id, dataset_id, created_at",
      workflows: "id, created_at",
      approvals: "id, dataset_id, plan_hash",
      telemetry: "id, ts, category, status, name",
      evalRuns: "id, ts",
    });
  }
}

let dbInstance: SheetPilotDB | null = null;

export function getLocalDB(): SheetPilotDB {
  if (!dbInstance) {
    dbInstance = new SheetPilotDB();
  }
  return dbInstance;
}

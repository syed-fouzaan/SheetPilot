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

class SheetPilotDB extends Dexie {
  datasets!: Table<LocalDatasetRecord, string>;
  versions!: Table<LocalVersionRecord, string>;
  operations!: Table<LocalOperationRecord, string>;
  workflows!: Table<SavedWorkflow, string>;
  approvals!: Table<LocalApprovalRecord, string>;

  constructor() {
    super("sheetpilot_local_v1");
    this.version(1).stores({
      datasets: "id, updated_at, name",
      versions: "id, dataset_id, parent_id, version_no",
      operations: "id, dataset_id, created_at",
      workflows: "id, created_at",
      approvals: "id, dataset_id, plan_hash",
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

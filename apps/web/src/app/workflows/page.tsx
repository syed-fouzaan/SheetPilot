"use client";

import React, { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Download,
  Play,
  Trash2,
  Upload,
  Workflow as WorkflowIcon,
} from "lucide-react";
import {
  commitApprovedLocalPlan,
  deleteLocalWorkflow,
  getLocalDatasetBundle,
  listLocalDatasets,
  listLocalWorkflows,
  previewLocalPlan,
  saveLocalWorkflow,
  triggerDownload,
} from "@/lib/local-engine";
import type { DatasetSummary, SavedWorkflow } from "@/lib/types";

export default function WorkflowsPage() {
  const router = useRouter();
  const [workflows, setWorkflows] = useState<SavedWorkflow[]>([]);
  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [targetDatasetId, setTargetDatasetId] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [wfs, dss] = await Promise.all([listLocalWorkflows(), listLocalDatasets()]);
    setWorkflows(wfs);
    setDatasets(dss);
    if (dss[0]) setTargetDatasetId((prev) => prev || dss[0].id);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleReplay = async (wf: SavedWorkflow) => {
    setError(null);
    setStatus(null);
    try {
      const bundle = await getLocalDatasetBundle(targetDatasetId);
      if (!bundle) throw new Error("Choose a target dataset first.");
      const missing = wf.required_columns.filter((c) => !bundle.version.columns.includes(c));
      if (missing.length > 0) {
        throw new Error(`Schema mismatch: target dataset is missing required column(s): ${missing.join(", ")}`);
      }
      const staged = await previewLocalPlan(bundle.summary.id, bundle.version, wf.operations);
      const newVer = await commitApprovedLocalPlan(bundle.summary.id, bundle.version.id, wf.operations, staged, "ui");
      setStatus(`Replayed "${wf.name}" onto "${bundle.summary.name}" → v${newVer.version_no} (${staged.summary.rows_affected} row(s) affected).`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Replay failed.");
    }
  };

  const handleExport = (wf: SavedWorkflow) => {
    triggerDownload(JSON.stringify(wf, null, 2), `${wf.name.replace(/\W+/g, "_")}.workflow.json`, "application/json");
  };

  const handleImport = async (file: File) => {
    setError(null);
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed.name || !Array.isArray(parsed.operations)) {
        throw new Error("Invalid workflow JSON schema.");
      }
      await saveLocalWorkflow(
        String(parsed.name),
        String(parsed.description ?? ""),
        parsed.operations,
        Array.isArray(parsed.required_columns) ? parsed.required_columns : [],
      );
      await load();
      setStatus(`Imported workflow "${parsed.name}".`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to import workflow.");
    }
  };

  return (
    <div className="mx-auto max-w-[1100px] px-4 py-8 sm:px-6 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-[26px] font-semibold tracking-[-0.02em] text-text-primary">
            Saved Workflows & Replay
          </h1>
          <p className="mt-1 text-[14px] text-text-secondary">
            Save reusable cleaning recipes from any Operation Drawer, validate required columns, and replay safely across new files.
          </p>
        </div>
        <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-control border border-border bg-bg-surface px-3.5 py-2 text-[13px] font-medium text-text-primary hover:bg-bg-subtle shrink-0">
          <Upload className="h-4 w-4" />
          Import workflow JSON
          <input
            type="file"
            accept=".json"
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleImport(f);
              e.target.value = "";
            }}
          />
        </label>
      </div>

      {status && (
        <div className="flex items-center justify-between gap-3 rounded-card border border-status-success/30 bg-status-successSoft px-4 py-3 text-[13px] text-status-success">
          <span>{status}</span>
          {targetDatasetId && (
            <button type="button" onClick={() => router.push(`/dataset?id=${encodeURIComponent(targetDatasetId)}`)} className="font-semibold underline shrink-0">
              View dataset
            </button>
          )}
        </div>
      )}
      {error && (
        <div className="flex items-center gap-2 rounded-card border border-status-danger/30 bg-status-dangerSoft px-4 py-3 text-[13px] text-status-danger">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {datasets.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-card border border-border bg-bg-surface px-4 py-3">
          <label className="text-[12px] font-medium text-text-secondary">Replay target dataset:</label>
          <select
            value={targetDatasetId}
            onChange={(e) => setTargetDatasetId(e.target.value)}
            className="rounded-control border border-border bg-bg-page px-3 py-1.5 text-[13px]"
          >
            {datasets.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} (v{d.head_version_no}, {d.row_count} rows)
              </option>
            ))}
          </select>
        </div>
      )}

      {workflows.length === 0 ? (
        <div className="rounded-card border border-border bg-bg-surface p-10 text-center">
          <WorkflowIcon className="mx-auto h-8 w-8 text-text-muted mb-2.5" />
          <h2 className="text-[16px] font-semibold text-text-primary">No saved workflows yet</h2>
          <p className="mt-1 text-[13px] text-text-secondary">
            Open any dataset, click <strong>Transform</strong>, configure an operation, and click <strong>Save workflow</strong>.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {workflows.map((wf) => (
            <div key={wf.id} className="rounded-card border border-border bg-bg-surface p-5 shadow-surface flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <h2 className="text-[15px] font-semibold text-text-primary">{wf.name}</h2>
                <p className="text-[13px] text-text-secondary">{wf.description || `${wf.operations.length} deterministic step(s)`}</p>
                {wf.required_columns.length > 0 && (
                  <p className="text-[11px] text-text-muted font-mono">
                    Requires columns: {wf.required_columns.join(", ")}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button type="button" onClick={() => handleExport(wf)} className="rounded-control border border-border bg-bg-page p-2 text-text-secondary hover:bg-bg-subtle" title="Export JSON">
                  <Download className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await deleteLocalWorkflow(wf.id);
                    await load();
                  }}
                  className="rounded-control border border-border bg-bg-page p-2 text-text-secondary hover:bg-status-dangerSoft hover:text-status-danger"
                  title="Delete workflow"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  disabled={!targetDatasetId}
                  onClick={() => handleReplay(wf)}
                  className="inline-flex items-center gap-1.5 rounded-control bg-accent px-3.5 py-2 text-[12px] font-medium text-text-inverse hover:bg-accent-hover disabled:opacity-45"
                >
                  <Play className="h-3.5 w-3.5" />
                  Replay
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

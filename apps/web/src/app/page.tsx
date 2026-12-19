"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Database,
  Download,
  FileJson,
  FileSpreadsheet,
  History,
  Lock,
  Plus,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import {
  createLocalDataset,
  deleteLocalDataset,
  inspectAndParseLocalFile,
  listLocalDatasets,
  triggerDownload,
  type LocalFileInspection,
} from "@/lib/local-engine";
import { getLocalDB } from "@/lib/local-db";
import type { CanonicalType, DatasetSummary } from "@/lib/types";

const SAMPLES = [
  {
    file: "customers_messy.csv",
    title: "Messy Customers (CSV)",
    subtitle: "Duplicates, mixed dates, bad emails, whitespace & outliers",
    icon: FileSpreadsheet,
  },
  {
    file: "customers_may_clean.csv",
    title: "May Snapshot (CSV)",
    subtitle: "Updated customer file ready for side-by-side comparison",
    icon: FileSpreadsheet,
  },
  {
    file: "sales_orders.json",
    title: "Sales Orders (Nested JSON)",
    subtitle: "Dot-path flattening, revenue metrics & duplicate rows",
    icon: FileJson,
  },
];

export default function WorkspacePage() {
  const router = useRouter();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Inspection modal state before creating dataset (TRD §8 Step 4–5)
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [inspection, setInspection] = useState<LocalFileInspection | null>(null);
  const [datasetName, setDatasetName] = useState("");
  const [typeOverrides, setTypeOverrides] = useState<Record<string, CanonicalType>>({});

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setDatasets(await listLocalDatasets());
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const handleFileSelected = async (file: File, opts?: { sheetName?: string }) => {
    setError(null);
    setBusy(true);
    try {
      const parsed = await inspectAndParseLocalFile(file, opts);
      setPendingFile(file);
      setInspection(parsed);
      setDatasetName(file.name.replace(/\.[^.]+$/, ""));
      const initial: Record<string, CanonicalType> = {};
      parsed.columns.forEach((c) => {
        initial[c.name] = c.inferred_type;
      });
      setTypeOverrides(initial);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read file.");
    } finally {
      setBusy(false);
    }
  };

  const handleLoadSample = async (filename: string) => {
    setError(null);
    setBusy(true);
    try {
      const res = await fetch(`/samples/${filename}`);
      if (!res.ok) throw new Error("Sample file could not be loaded.");
      const blob = await res.blob();
      const file = new File([blob], filename, { type: blob.type || "text/plain" });
      await handleFileSelected(file);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Sample load failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleCreateDataset = async () => {
    if (!inspection) return;
    setBusy(true);
    setError(null);
    try {
      const created = await createLocalDataset(inspection, datasetName || inspection.filename, typeOverrides);
      setInspection(null);
      setPendingFile(null);
      router.push(`/dataset?id=${encodeURIComponent(created.id)}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to create dataset.");
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: string, name: string) => {
    if (!window.confirm(`Delete "${name}" and all its local versions?`)) return;
    await deleteLocalDataset(id);
    await refresh();
  };

  const handleExportBundle = async () => {
    const db = getLocalDB();
    const payload = {
      format: "sheetpilot_bundle_v1",
      exported_at: new Date().toISOString(),
      datasets: await db.datasets.toArray(),
      versions: await db.versions.toArray(),
      operations: await db.operations.toArray(),
      workflows: await db.workflows.toArray(),
    };
    triggerDownload(
      JSON.stringify(payload),
      `sheetpilot_workspace_${new Date().toISOString().slice(0, 10)}.sheetpilot.json`,
      "application/json",
    );
  };

  const handleImportBundle = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (parsed.format !== "sheetpilot_bundle_v1") {
        throw new Error("Unrecognized bundle format.");
      }
      const db = getLocalDB();
      await db.transaction("rw", db.datasets, db.versions, db.operations, db.workflows, async () => {
        if (Array.isArray(parsed.datasets)) await db.datasets.bulkPut(parsed.datasets);
        if (Array.isArray(parsed.versions)) await db.versions.bulkPut(parsed.versions);
        if (Array.isArray(parsed.operations)) await db.operations.bulkPut(parsed.operations);
        if (Array.isArray(parsed.workflows)) await db.workflows.bulkPut(parsed.workflows);
      });
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Bundle import failed.");
    }
  };

  return (
    <div className="mx-auto max-w-[1440px] px-4 py-8 sm:px-6 sm:py-10">
      {/* Hero / Workspace header */}
      <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between mb-8">
        <div className="max-w-2xl">
          <div className="inline-flex items-center gap-1.5 rounded-full border border-border bg-bg-surface px-3 py-1 text-[12px] font-medium text-text-secondary mb-3">
            <Lock className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <span>Local-first · No account or API key required</span>
          </div>
          <h1 className="text-[28px] sm:text-[34px] font-semibold tracking-[-0.025em] leading-[1.15] text-text-primary text-balance">
            Your data. Clean, understood and ready to use.
          </h1>
          <p className="mt-2.5 text-[15px] leading-[1.55] text-text-secondary text-pretty">
            Upload CSV, XLSX, or JSON files to profile structure, surface quality issues, preview deterministic
            transformations, branch history with instant undo/redo, and export formula-safe outputs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {datasets.length > 0 && (
            <button
              type="button"
              onClick={handleExportBundle}
              className="inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-surface px-3.5 py-2 text-[13px] font-medium text-text-primary hover:bg-bg-subtle transition-colors"
            >
              <Download className="h-3.5 w-3.5 shrink-0" />
              Export bundle
            </button>
          )}
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-control border border-border bg-bg-surface px-3.5 py-2 text-[13px] font-medium text-text-primary hover:bg-bg-subtle transition-colors">
            <Upload className="h-3.5 w-3.5 shrink-0" />
            Import bundle
            <input
              type="file"
              accept=".json"
              className="sr-only"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleImportBundle(f);
                e.target.value = "";
              }}
            />
          </label>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-control bg-accent px-4 py-2 text-[13px] font-medium text-text-inverse hover:bg-accent-hover transition-colors shadow-sm"
          >
            <Plus className="h-4 w-4 shrink-0" />
            Upload dataset
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".csv,.tsv,.xlsx,.json,.ndjson"
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleFileSelected(f);
              e.target.value = "";
            }}
          />
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="mb-6 flex items-start gap-3 rounded-card border border-status-danger/30 bg-status-dangerSoft px-4 py-3 text-[13px] text-status-danger"
        >
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
          <div className="min-w-0">
            <p className="font-medium">Could not import file</p>
            <p className="mt-0.5 opacity-90">{error}</p>
          </div>
        </div>
      )}

      {/* Dropzone */}
      <section
        onDragOver={(e) => {
          e.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragActive(false);
          const f = e.dataTransfer.files?.[0];
          if (f) handleFileSelected(f);
        }}
        className={`rounded-panel border-2 border-dashed p-7 sm:p-10 transition-all text-center ${
          dragActive
            ? "border-accent bg-accent-soft/50"
            : "border-border-strong bg-bg-surface hover:border-accent/60"
        }`}
      >
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-card bg-accent-soft text-accent-text mb-4">
          <Upload className="h-5 w-5" strokeWidth={1.9} />
        </div>
        <h2 className="text-[17px] font-semibold tracking-[-0.01em] text-text-primary">
          {busy ? "Parsing & inspecting file…" : "Drop a CSV, XLSX, or JSON file here"}
        </h2>
        <p className="mt-1.5 text-[13px] text-text-secondary max-w-md mx-auto">
          Files stay strictly in your browser (IndexedDB). We validate headers, sniff delimiters, infer column types, and preview 100 rows before creating a dataset.
        </p>

        <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
          {SAMPLES.map((sample) => {
            const Icon = sample.icon;
            return (
              <button
                key={sample.file}
                type="button"
                disabled={busy}
                onClick={() => handleLoadSample(sample.file)}
                className="group inline-flex items-center gap-2.5 rounded-card border border-border bg-bg-page px-3.5 py-2.5 text-left hover:border-accent/50 hover:bg-bg-surface transition-colors disabled:opacity-60"
              >
                <Icon className="h-4 w-4 text-accent-text shrink-0" />
                <span className="min-w-0">
                  <span className="block text-[13px] font-medium text-text-primary leading-tight">
                    Try {sample.title}
                  </span>
                  <span className="block text-[11px] text-text-muted mt-0.5 leading-tight">
                    {sample.subtitle}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Saved Datasets Grid */}
      <section className="mt-10">
        <div className="flex items-center justify-between gap-4 mb-4">
          <div>
            <h2 className="text-[18px] font-semibold tracking-[-0.015em] text-text-primary">
              Your workspace
            </h2>
            <p className="text-[13px] text-text-muted">
              {datasets.length === 0
                ? "Imported datasets and immutable version histories persist automatically in this browser."
                : `${datasets.length} dataset${datasets.length === 1 ? "" : "s"} saved locally on this device.`}
            </p>
          </div>
        </div>

        {loading ? (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {[1, 2, 3].map((k) => (
              <div key={k} className="h-36 rounded-card border border-border bg-bg-surface animate-pulse" />
            ))}
          </div>
        ) : datasets.length === 0 ? (
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="rounded-card border border-border bg-bg-surface p-5">
              <CheckCircle2 className="h-5 w-5 text-accent-text mb-2.5" />
              <h3 className="text-[14px] font-semibold text-text-primary">Deterministic cleaning</h3>
              <p className="mt-1 text-[13px] text-text-secondary text-pretty">
                18 spec-defined operations with canonical plan hashes, preview-before-commit, and zero silent changes.
              </p>
            </div>
            <div className="rounded-card border border-border bg-bg-surface p-5">
              <History className="h-5 w-5 text-accent-text mb-2.5" />
              <h3 className="text-[14px] font-semibold text-text-primary">Branching version graph</h3>
              <p className="mt-1 text-[13px] text-text-secondary text-pretty">
                Originals are never overwritten. Undo, redo, restore any snapshot, or branch cleanly from an older version.
              </p>
            </div>
            <div className="rounded-card border border-border bg-bg-surface p-5">
              <Sparkles className="h-5 w-5 text-accent-text mb-2.5" />
              <h3 className="text-[14px] font-semibold text-text-primary">Optional Gemini & MCP</h3>
              <p className="mt-1 text-[13px] text-text-secondary text-pretty">
                Use AI planning with explicit disclosure levels (0–3) and connect Claude/Cursor via the included Python MCP server.
              </p>
            </div>
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {datasets.map((ds) => (
              <div
                key={ds.id}
                className="group relative flex flex-col justify-between rounded-card border border-border bg-bg-surface p-5 shadow-surface hover:border-accent/60 transition-all"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-control bg-accent-soft text-accent-text">
                      <Database className="h-4 w-4" />
                    </span>
                    <div className="min-w-0">
                      <Link
                        href={`/dataset?id=${encodeURIComponent(ds.id)}`}
                        className="block truncate text-[15px] font-semibold text-text-primary hover:text-accent-text transition-colors"
                      >
                        {ds.name}
                      </Link>
                      <span className="block truncate text-[12px] text-text-muted font-mono">
                        v{ds.head_version_no} · {ds.version_count} version{ds.version_count === 1 ? "" : "s"}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDelete(ds.id, ds.name)}
                    aria-label={`Delete ${ds.name}`}
                    className="rounded-control p-1.5 text-text-muted hover:bg-status-dangerSoft hover:text-status-danger transition-colors shrink-0"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>

                <div className="mt-4 grid grid-cols-3 gap-2 rounded-control bg-bg-subtle p-2.5 text-center tabular-nums">
                  <div>
                    <span className="block text-[11px] text-text-muted">Rows</span>
                    <span className="text-[13px] font-semibold text-text-primary">{ds.row_count.toLocaleString()}</span>
                  </div>
                  <div>
                    <span className="block text-[11px] text-text-muted">Cols</span>
                    <span className="text-[13px] font-semibold text-text-primary">{ds.col_count}</span>
                  </div>
                  <div>
                    <span className="block text-[11px] text-text-muted">Complete</span>
                    <span className="text-[13px] font-semibold text-text-primary">{ds.completeness_pct}%</span>
                  </div>
                </div>

                <div className="mt-4 flex items-center justify-between gap-3">
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium tabular-nums ${
                      ds.issue_count > 0
                        ? "bg-status-warnSoft text-status-warn"
                        : "bg-status-successSoft text-status-success"
                    }`}
                  >
                    {ds.issue_count > 0 ? `${ds.issue_count} issue${ds.issue_count === 1 ? "" : "s"}` : "No issues"}
                  </span>

                  <Link
                    href={`/dataset?id=${encodeURIComponent(ds.id)}`}
                    className="inline-flex items-center gap-1 text-[13px] font-medium text-accent-text hover:underline"
                  >
                    Open workbench
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Link>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Pre-Import Inspection Modal (TRD §8: preview 100 rows, sheet picker, type overrides) */}
      {inspection && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-label="Inspect uploaded file"
        >
          <div className="contain-scroll flex max-h-[90dvh] w-full max-w-4xl flex-col rounded-panel border border-border bg-bg-surface shadow-elevated overflow-hidden">
            <div className="flex items-center justify-between gap-4 border-b border-border px-6 py-4">
              <div className="min-w-0">
                <h2 className="text-[17px] font-semibold text-text-primary truncate">
                  Inspect before importing
                </h2>
                <p className="text-[12px] text-text-muted font-mono truncate mt-0.5">
                  {inspection.filename} · {inspection.format.toUpperCase()} · {inspection.rows.length.toLocaleString()} rows · SHA-256 {inspection.sha256.slice(0, 12)}…
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setInspection(null);
                  setPendingFile(null);
                }}
                className="rounded-control border border-border px-3 py-1.5 text-[12px] font-medium text-text-secondary hover:bg-bg-subtle"
              >
                Cancel
              </button>
            </div>

            <div className="contain-scroll flex-1 overflow-y-auto p-6 space-y-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-[12px] font-medium text-text-secondary mb-1.5">
                    Dataset name
                  </label>
                  <input
                    type="text"
                    value={datasetName}
                    onChange={(e) => setDatasetName(e.target.value)}
                    className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-base sm:text-[13px] text-text-primary"
                  />
                </div>
                {inspection.sheets.length > 1 && pendingFile && (
                  <div>
                    <label className="block text-[12px] font-medium text-text-secondary mb-1.5">
                      Excel worksheet
                    </label>
                    <select
                      value={inspection.selected_sheet}
                      onChange={(e) => handleFileSelected(pendingFile, { sheetName: e.target.value })}
                      className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-base sm:text-[13px] text-text-primary"
                    >
                      {inspection.sheets.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              {inspection.warnings.length > 0 && (
                <div className="rounded-card border border-status-warn/30 bg-status-warnSoft px-4 py-3 text-[13px] text-status-warn space-y-1">
                  {inspection.warnings.map((w, i) => (
                    <p key={i}>• {w}</p>
                  ))}
                </div>
              )}

              <div>
                <h3 className="text-[13px] font-semibold text-text-primary mb-2">
                  Detected schema ({inspection.columns.length} columns) — override types if needed
                </h3>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {inspection.columns.map((col) => (
                    <div
                      key={col.name}
                      className="flex items-center justify-between gap-2 rounded-control border border-border bg-bg-page px-3 py-2"
                    >
                      <div className="min-w-0">
                        <span className="block truncate text-[12px] font-medium font-mono text-text-primary">
                          {col.name}
                        </span>
                        <span className="text-[11px] text-text-muted tabular-nums">
                          {Math.round(col.confidence * 100)}% conf.
                        </span>
                      </div>
                      <select
                        value={typeOverrides[col.name] ?? col.inferred_type}
                        onChange={(e) =>
                          setTypeOverrides((prev) => ({
                            ...prev,
                            [col.name]: e.target.value as CanonicalType,
                          }))
                        }
                        className="rounded border border-border bg-bg-surface px-2 py-1 text-[11px] text-text-primary"
                      >
                        <option value="string">string</option>
                        <option value="int64">int64</option>
                        <option value="float64">float64</option>
                        <option value="boolean">boolean</option>
                        <option value="date">date</option>
                      </select>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <h3 className="text-[13px] font-semibold text-text-primary mb-2">
                  Preview (first {Math.min(inspection.rows.length, 8)} rows)
                </h3>
                <div className="overflow-x-auto rounded-card border border-border">
                  <table className="w-full text-left text-[12px] border-collapse">
                    <thead className="bg-bg-subtle">
                      <tr>
                        {inspection.raw_columns.map((c) => (
                          <th key={c} className="whitespace-nowrap border-b border-border px-3 py-2 font-mono font-medium text-text-secondary">
                            {c}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle bg-bg-surface">
                      {inspection.rows.slice(0, 8).map((row) => (
                        <tr key={row.__row_id}>
                          {inspection.raw_columns.map((c) => (
                            <td key={c} className="whitespace-nowrap max-w-[200px] truncate px-3 py-1.5 font-mono text-text-primary">
                              {row[c] === null || row[c] === "" ? (
                                <span className="text-text-muted italic">null</span>
                              ) : (
                                String(row[c])
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 border-t border-border bg-bg-subtle/50 px-6 py-3.5">
              <button
                type="button"
                onClick={() => {
                  setInspection(null);
                  setPendingFile(null);
                }}
                className="rounded-control border border-border bg-bg-surface px-4 py-2 text-[13px] font-medium text-text-secondary hover:bg-bg-subtle"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleCreateDataset}
                className="inline-flex items-center gap-1.5 rounded-control bg-accent px-4 py-2 text-[13px] font-medium text-text-inverse hover:bg-accent-hover transition-colors disabled:opacity-60"
              >
                Create dataset
                <ArrowRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

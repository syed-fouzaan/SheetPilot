"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, GitCompareArrows, Merge } from "lucide-react";
import {
  compareLocalVersions,
  createJoinedLocalDataset,
  getLocalDatasetBundle,
  listLocalDatasets,
} from "@/lib/local-engine";
import type { CompareResult, DatasetSummary } from "@/lib/types";

export default function ComparePage() {
  const router = useRouter();
  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [leftId, setLeftId] = useState("");
  const [rightId, setRightId] = useState("");
  const [sharedCols, setSharedCols] = useState<string[]>([]);
  const [keyCol, setKeyCol] = useState("");
  const [joinType, setJoinType] = useState<"inner" | "left">("left");
  const [result, setResult] = useState<CompareResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    listLocalDatasets().then((list) => {
      setDatasets(list);
      if (list[0]) setLeftId(list[0].id);
      if (list[1]) setRightId(list[1].id);
      else if (list[0]) setRightId(list[0].id);
    });
  }, []);

  useEffect(() => {
    const l = datasets.find((d) => d.id === leftId);
    const r = datasets.find((d) => d.id === rightId);
    if (!l || !r) {
      setSharedCols([]);
      return;
    }
    const rSet = new Set(r.schema.map((s) => s.name));
    const common = l.schema.map((s) => s.name).filter((c) => rSet.has(c));
    setSharedCols(common);
    if (!common.includes(keyCol)) setKeyCol(common[0] ?? "");
  }, [datasets, leftId, rightId, keyCol]);

  const handleCompare = async () => {
    setError(null);
    setResult(null);
    try {
      const lb = await getLocalDatasetBundle(leftId);
      const rb = await getLocalDatasetBundle(rightId);
      if (!lb || !rb || !keyCol) throw new Error("Select two datasets and a shared key column.");
      setResult(compareLocalVersions(lb.version, rb.version, [keyCol]));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Comparison failed.");
    }
  };

  const handleJoin = async () => {
    setError(null);
    try {
      const lb = await getLocalDatasetBundle(leftId);
      const rb = await getLocalDatasetBundle(rightId);
      if (!lb || !rb || !keyCol) throw new Error("Select two datasets and a shared key column.");
      const { summary } = await createJoinedLocalDataset(
        lb.version,
        rb.version,
        keyCol,
        keyCol,
        joinType,
        `${lb.summary.name} + ${rb.summary.name}`,
      );
      router.push(`/dataset?id=${encodeURIComponent(summary.id)}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Join failed.");
    }
  };

  return (
    <div className="mx-auto max-w-[1200px] px-4 py-8 sm:px-6 space-y-6">
      <div>
        <h1 className="text-[26px] font-semibold tracking-[-0.02em] text-text-primary">
          Compare & Join Datasets
        </h1>
        <p className="mt-1 text-[14px] text-text-secondary">
          Identify added, removed, and changed rows by key column — or merge two datasets into a new versioned table.
        </p>
      </div>

      <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-4">
        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label className="block text-[12px] font-medium text-text-secondary mb-1.5">Left dataset</label>
            <select value={leftId} onChange={(e) => setLeftId(e.target.value)} className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-[13px]">
              {datasets.map((d) => <option key={d.id} value={d.id}>{d.name} ({d.row_count} rows)</option>)}
            </select>
          </div>
          <div>
            <label className="block text-[12px] font-medium text-text-secondary mb-1.5">Right dataset</label>
            <select value={rightId} onChange={(e) => setRightId(e.target.value)} className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-[13px]">
              {datasets.map((d) => <option key={d.id} value={d.id}>{d.name} ({d.row_count} rows)</option>)}
            </select>
          </div>
          <div>
            <label className="block text-[12px] font-medium text-text-secondary mb-1.5">Key column</label>
            <select value={keyCol} onChange={(e) => setKeyCol(e.target.value)} className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-[13px] font-mono">
              {sharedCols.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-border-subtle">
          <div className="flex items-center gap-2 text-[12px] text-text-secondary">
            <span>Join type:</span>
            <select value={joinType} onChange={(e) => setJoinType(e.target.value as "inner" | "left")} className="rounded border border-border bg-bg-page px-2 py-1 text-[12px]">
              <option value="left">Left join</option>
              <option value="inner">Inner join</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!leftId || !rightId || !keyCol}
              onClick={handleJoin}
              className="inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-page px-4 py-2 text-[13px] font-medium text-text-primary hover:bg-bg-subtle disabled:opacity-45"
            >
              <Merge className="h-4 w-4" />
              Merge into new dataset
            </button>
            <button
              type="button"
              disabled={!leftId || !rightId || !keyCol}
              onClick={handleCompare}
              className="inline-flex items-center gap-1.5 rounded-control bg-accent px-4 py-2 text-[13px] font-medium text-text-inverse hover:bg-accent-hover disabled:opacity-45"
            >
              <GitCompareArrows className="h-4 w-4" />
              Compare diffs
            </button>
          </div>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-card border border-status-danger/30 bg-status-dangerSoft px-4 py-3 text-[13px] text-status-danger">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {datasets.length < 2 && (
        <div className="rounded-card border border-border bg-bg-surface p-6 text-center text-[13px] text-text-secondary">
          Upload at least two datasets on the Workspace tab (try <strong>Messy Customers</strong> + <strong>May Snapshot</strong>) to compare them side by side.
        </div>
      )}

      {result && (
        <div className="space-y-4">
          {result.warnings.map((w, i) => (
            <div key={i} className="rounded-card border border-status-warn/30 bg-status-warnSoft px-4 py-2.5 text-[13px] text-status-warn">
              {w}
            </div>
          ))}
          <div className="grid gap-3 grid-cols-2 sm:grid-cols-4 tabular-nums">
            <div className="rounded-card border border-border bg-bg-surface p-4"><span className="text-[11px] uppercase text-text-muted">Added</span><b className="block text-[24px] text-status-success">{result.added_count}</b></div>
            <div className="rounded-card border border-border bg-bg-surface p-4"><span className="text-[11px] uppercase text-text-muted">Removed</span><b className="block text-[24px] text-status-danger">{result.removed_count}</b></div>
            <div className="rounded-card border border-border bg-bg-surface p-4"><span className="text-[11px] uppercase text-text-muted">Changed</span><b className="block text-[24px] text-status-warn">{result.changed_count}</b></div>
            <div className="rounded-card border border-border bg-bg-surface p-4"><span className="text-[11px] uppercase text-text-muted">Unchanged</span><b className="block text-[24px] text-text-primary">{result.unchanged_count}</b></div>
          </div>

          {result.changed_sample.length > 0 && (
            <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-3">
              <h2 className="text-[15px] font-semibold text-text-primary">Changed records</h2>
              <div className="space-y-2">
                {result.changed_sample.slice(0, 20).map((row, idx) => (
                  <div key={idx} className="rounded-control border border-border bg-bg-page p-3 text-[12px]">
                    <span className="font-mono font-semibold text-text-primary">
                      {Object.entries(row.key).map(([k, v]) => `${k}=${v}`).join(", ")}
                    </span>
                    <div className="mt-1.5 flex flex-wrap gap-2">
                      {Object.entries(row.changes).map(([col, diff]) => (
                        <span key={col} className="rounded bg-bg-surface border border-border-subtle px-2 py-0.5 font-mono text-[11px]">
                          <strong>{col}:</strong>{" "}
                          <span className="text-status-danger line-through">{String(diff.before ?? "null")}</span>{" "}
                          → <span className="text-status-success">{String(diff.after ?? "null")}</span>
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

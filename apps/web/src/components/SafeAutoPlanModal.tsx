"use client";

import React, { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Eye, Play, ShieldCheck, Sparkles, X } from "lucide-react";
import { buildSafeAutoPlan, type AutoPlanStep } from "@/lib/code-export";
import {
  commitApprovedLocalPlan,
  previewLocalPlan,
  type StagedLocalPreview,
} from "@/lib/local-engine";
import { computeHealthScore } from "@/lib/health-score";
import { profileLocalTable } from "@/lib/local-engine";
import type { LocalVersionRecord } from "@/lib/local-db";

export function SafeAutoPlanModal({
  open,
  datasetId,
  version,
  onClose,
  onCommitted,
}: {
  open: boolean;
  datasetId: string;
  version: LocalVersionRecord;
  onClose: () => void;
  onCommitted: (msg: string) => void;
}) {
  const [steps, setSteps] = useState<AutoPlanStep[]>([]);
  const [staged, setStaged] = useState<StagedLocalPreview | null>(null);
  const [scoreAfter, setScoreAfter] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scoreBefore = computeHealthScore(version.profile, version.issues).overall;

  useEffect(() => {
    if (!open) return;
    setSteps(buildSafeAutoPlan(version.issues));
    setStaged(null);
    setScoreAfter(null);
    setError(null);
  }, [open, version]);

  if (!open) return null;

  const selectedCalls = steps.filter((s) => s.enabled).map((s) => s.call);

  const handlePreview = async () => {
    if (!selectedCalls.length) {
      setError("Select at least one step to preview.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const prev = await previewLocalPlan(datasetId, version, selectedCalls);
      setStaged(prev);
      const { profile, issues } = profileLocalTable(prev.rows, prev.columns);
      setScoreAfter(computeHealthScore(profile, issues).overall);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Auto-plan preview failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleApply = async () => {
    if (!staged) return;
    setBusy(true);
    setError(null);
    try {
      const newVer = await commitApprovedLocalPlan(datasetId, version.id, selectedCalls, staged, "ui");
      onCommitted(
        `Applied ${selectedCalls.length} safe step(s) as v${newVer.version_no}${
          scoreAfter !== null ? ` · Health Score ${scoreBefore} → ${scoreAfter}` : ""
        }.`,
      );
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Apply failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="Safe Auto-Plan"
    >
      <div className="contain-scroll flex max-h-[88dvh] w-full max-w-2xl flex-col overflow-hidden rounded-panel border border-border bg-bg-surface shadow-elevated">
        <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-accent-text" />
            <div>
              <h2 className="text-[16px] font-semibold text-text-primary">Safe Auto-Plan (Zero AI)</h2>
              <p className="text-[12px] text-text-muted">
                Bundles strictly non-destructive fixes into one previewable, undoable commit.
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-control p-1.5 text-text-muted hover:bg-bg-subtle">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="contain-scroll flex-1 overflow-y-auto p-5 space-y-4">
          {steps.length === 0 ? (
            <div className="rounded-card border border-border bg-bg-page p-8 text-center">
              <CheckCircle2 className="mx-auto h-7 w-7 text-status-success mb-2" />
              <p className="text-[14px] font-medium text-text-primary">Nothing left to auto-fix</p>
              <p className="text-[12px] text-text-muted mt-1">All detected non-destructive issues are already clean.</p>
            </div>
          ) : (
            <div className="space-y-2">
              {steps.map((step) => (
                <label
                  key={step.id}
                  className={`flex cursor-pointer items-start gap-3 rounded-card border p-3.5 transition-colors ${
                    step.enabled ? "border-accent/50 bg-accent-soft/25" : "border-border bg-bg-page"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={step.enabled}
                    onChange={(e) => {
                      setSteps((prev) =>
                        prev.map((s) => (s.id === step.id ? { ...s, enabled: e.target.checked } : s)),
                      );
                      setStaged(null);
                      setScoreAfter(null);
                    }}
                    className="mt-0.5 h-4 w-4 accent-[#0f766e]"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-bg-surface border border-border-subtle px-2 py-0.5 font-mono text-[10px] font-semibold text-text-secondary">
                        {step.issueRule}
                      </span>
                      <span className="text-[13px] font-medium text-text-primary">{step.label}</span>
                    </div>
                    <p className="mt-1 text-[11px] text-text-muted">{step.rationale}</p>
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1 text-[10px] font-medium text-status-success">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    Safe
                  </span>
                </label>
              ))}
            </div>
          )}

          {error && (
            <div className="flex items-center gap-2 rounded-card bg-status-dangerSoft px-3.5 py-2.5 text-[12px] text-status-danger">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {staged && (
            <div className="rounded-card border border-accent/40 bg-accent-soft/30 p-4 grid grid-cols-3 gap-3 text-center tabular-nums">
              <div>
                <span className="block text-[11px] text-text-muted">Health Score</span>
                <span className="text-[16px] font-bold text-text-primary">
                  {scoreBefore} → <span className="text-status-success">{scoreAfter ?? scoreBefore}</span>
                </span>
              </div>
              <div>
                <span className="block text-[11px] text-text-muted">Rows affected</span>
                <span className="text-[16px] font-bold text-accent-text">{staged.summary.rows_affected}</span>
              </div>
              <div>
                <span className="block text-[11px] text-text-muted">Columns</span>
                <span className="text-[16px] font-bold text-text-primary">
                  {staged.summary.cols_before} → {staged.summary.cols_after}
                </span>
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border bg-bg-subtle/40 px-5 py-3.5">
          <button
            type="button"
            disabled={busy || selectedCalls.length === 0}
            onClick={handlePreview}
            className="inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-surface px-3.5 py-2 text-[13px] font-medium text-text-primary hover:bg-bg-subtle disabled:opacity-45"
          >
            <Eye className="h-3.5 w-3.5" />
            Preview ({selectedCalls.length} steps)
          </button>
          <button
            type="button"
            disabled={busy || !staged}
            onClick={handleApply}
            className="inline-flex items-center gap-1.5 rounded-control bg-accent px-4 py-2 text-[13px] font-medium text-text-inverse hover:bg-accent-hover disabled:opacity-45"
          >
            <Play className="h-3.5 w-3.5" />
            Apply safe plan
          </button>
        </div>
      </div>
    </div>
  );
}

"use client";

import React, { useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Eye, Lock, Send, Sparkles, X } from "lucide-react";
import { OPERATION_REGISTRY } from "@/lib/local-engine";
import { apiPlanWithGeminiDirect } from "@/lib/remote-api";
import { estimateCostUsd, estimateTokens, recordTelemetry } from "@/lib/observability";
import { useAppStore, type AIDisclosureLevel } from "@/lib/store";
import type { LocalVersionRecord } from "@/lib/local-db";
import type { OperationCall } from "@/lib/types";

interface Props {
  open: boolean;
  version: LocalVersionRecord;
  onClose: () => void;
  onPreviewPlan: (op: OperationCall) => void;
}

export function AssistantPanel({ open, version, onClose, onPreviewPlan }: Props) {
  const { geminiKey, geminiModel, aiDisclosureLevel, setAiDisclosureLevel } = useAppStore();
  const [prompt, setPrompt] = useState("Find duplicate customers by email and normalize customer names to title case. Do not delete anything.");
  const [showPayload, setShowPayload] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<{
    interpretation: string;
    operations: OperationCall[];
    clarifying_questions: string[];
    assumptions: string[];
    unsupported_requests: string[];
  } | null>(null);

  const contextPayload = useMemo(() => {
    if (aiDisclosureLevel === 0) return {};
    const ctx: Record<string, unknown> = {
      columns: version.schema.map((s) => ({ name: s.name, type: s.declared_type })),
    };
    if (aiDisclosureLevel >= 2) {
      ctx.profile_summary = {
        row_count: version.profile.row_count,
        completeness_pct: version.profile.completeness_pct,
        columns: version.profile.columns.map((c) => ({
          name: c.name,
          missing: c.missing_total,
          distinct: c.distinct_count,
        })),
      };
    }
    if (aiDisclosureLevel >= 3) {
      ctx.sample_rows = version.rows.slice(0, 5).map(({ __row_id: _, ...rest }) => rest);
    }
    return ctx;
  }, [version, aiDisclosureLevel]);

  if (!open) return null;

  const handleAsk = async () => {
    setError(null);
    setPlan(null);
    if (aiDisclosureLevel === 0) {
      await recordTelemetry({
        category: "security",
        name: "ai.blocked_level_0",
        status: "blocked",
        duration_ms: 0,
        dataset_id: version.dataset_id,
        payload_level: 0,
      });
      setError("AI assistant is disabled at Level 0. Choose Level 1–3 to send schema context.");
      return;
    }
    if (!geminiKey.trim()) {
      setError("Add your Gemini API key in Settings (kept in memory only) to enable AI planning. All manual tools remain 100% functional.");
      return;
    }
    setBusy(true);
    const t0 = performance.now();
    const tokensIn = estimateTokens(prompt + JSON.stringify(contextPayload)) + 420;
    try {
      const registrySummary = OPERATION_REGISTRY.map((s) => ({
        operation: s.name,
        description: s.description,
        params_schema: s.params_schema,
      }));
      const result = await apiPlanWithGeminiDirect(
        geminiKey,
        geminiModel,
        prompt,
        aiDisclosureLevel,
        contextPayload,
        registrySummary,
      );
      const tokensOut = estimateTokens(JSON.stringify(result));
      await recordTelemetry({
        category: "ai",
        name: "gemini.plan",
        status: "ok",
        duration_ms: performance.now() - t0,
        dataset_id: version.dataset_id,
        model: geminiModel,
        payload_level: aiDisclosureLevel,
        tokens_in: tokensIn,
        tokens_out: tokensOut,
        cost_usd: estimateCostUsd(geminiModel, tokensIn, tokensOut),
        meta: { proposed_ops: result.operations.length, clarifications: result.clarifying_questions.length },
      });
      setPlan(result);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Gemini request failed.";
      await recordTelemetry({
        category: "ai",
        name: "gemini.plan",
        status: "error",
        duration_ms: performance.now() - t0,
        dataset_id: version.dataset_id,
        model: geminiModel,
        payload_level: aiDisclosureLevel,
        tokens_in: tokensIn,
        tokens_out: 0,
        cost_usd: estimateCostUsd(geminiModel, tokensIn, 0),
        error_message: msg,
      });
      setError(msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label="Gemini AI Planner"
    >
      <div className="contain-scroll flex h-full w-full max-w-[460px] flex-col border-l border-border bg-bg-surface shadow-elevated">
        <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-accent-text" />
            <div>
              <h2 className="text-[15px] font-semibold text-text-primary leading-tight">Gemini Planner (Optional)</h2>
              <p className="text-[11px] text-text-muted mt-0.5">Never writes data · Drafts typed plans for approval</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close AI assistant" className="rounded-control p-1.5 text-text-muted hover:bg-bg-subtle">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="contain-scroll flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {/* Disclosure level selector (PRD v2.0 §11) */}
          <div className="rounded-card border border-border bg-bg-page p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-text-primary">
                <Lock className="h-3.5 w-3.5 text-accent-text" />
                What Gemini may see
              </span>
              <button
                type="button"
                onClick={() => setShowPayload((s) => !s)}
                className="text-[11px] font-medium text-accent-text hover:underline"
              >
                {showPayload ? "Hide payload" : "Inspect payload"}
              </button>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {([0, 1, 2, 3] as AIDisclosureLevel[]).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  onClick={() => setAiDisclosureLevel(lvl)}
                  className={`rounded-control border px-2 py-1.5 text-[11px] font-medium transition-colors ${
                    aiDisclosureLevel === lvl
                      ? "border-accent bg-accent-soft text-accent-text"
                      : "border-border bg-bg-surface text-text-secondary hover:bg-bg-subtle"
                  }`}
                >
                  Level {lvl}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-text-muted leading-snug">
              {aiDisclosureLevel === 0 && "Nothing sent; assistant disabled."}
              {aiDisclosureLevel === 1 && "Column names and inferred types only (default)."}
              {aiDisclosureLevel === 2 && "Schema + aggregate profile counts (no row values)."}
              {aiDisclosureLevel === 3 && "Schema + profile + 5 fenced sample rows."}
            </p>
            {showPayload && (
              <pre className="max-h-40 overflow-auto rounded-control border border-border bg-bg-surface p-2.5 text-[10px] font-mono text-text-secondary">
                {JSON.stringify(contextPayload, null, 2)}
              </pre>
            )}
          </div>

          {!geminiKey && (
            <div className="rounded-card border border-status-warn/30 bg-status-warnSoft px-3.5 py-2.5 text-[12px] text-status-warn">
              No Gemini key set for this session.{" "}
              <Link href="/settings" onClick={onClose} className="font-semibold underline">
                Add key in Settings
              </Link>
              .
            </div>
          )}

          <div>
            <label className="block text-[12px] font-medium text-text-secondary mb-1.5">
              Describe what you want to clean or transform
            </label>
            <textarea
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-base sm:text-[13px] text-text-primary"
            />
            <button
              type="button"
              disabled={busy}
              onClick={handleAsk}
              className="mt-2.5 inline-flex w-full items-center justify-center gap-1.5 rounded-control bg-accent px-4 py-2 text-[13px] font-medium text-text-inverse hover:bg-accent-hover disabled:opacity-60 transition-colors"
            >
              <Send className="h-3.5 w-3.5" />
              {busy ? "Generating validated plan…" : "Draft transformation plan"}
            </button>
          </div>

          {error && (
            <div className="flex items-start gap-2 rounded-card border border-status-danger/30 bg-status-dangerSoft px-3.5 py-2.5 text-[12px] text-status-danger">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {plan && (
            <div className="space-y-3 rounded-card border border-border bg-bg-page p-4">
              {plan.interpretation && (
                <div>
                  <span className="block text-[11px] font-semibold uppercase tracking-[0.04em] text-text-muted">Interpretation</span>
                  <p className="mt-1 text-[13px] text-text-primary">{plan.interpretation}</p>
                </div>
              )}

              {plan.clarifying_questions.length > 0 && (
                <div className="rounded-control bg-status-warnSoft px-3 py-2 text-[12px] text-status-warn">
                  <strong className="block mb-1">Questions before proceeding:</strong>
                  {plan.clarifying_questions.map((q, i) => <p key={i}>• {q}</p>)}
                </div>
              )}

              {plan.operations.length > 0 && (
                <div className="space-y-2">
                  <span className="block text-[11px] font-semibold uppercase tracking-[0.04em] text-text-muted">
                    Proposed operations ({plan.operations.length})
                  </span>
                  {plan.operations.map((op, i) => (
                    <div key={i} className="rounded-control border border-border bg-bg-surface p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[12px] font-semibold text-text-primary">{op.operation}</span>
                        <button
                          type="button"
                          onClick={() => {
                            onPreviewPlan(op);
                            onClose();
                          }}
                          className="inline-flex items-center gap-1 rounded-control bg-accent-soft px-2.5 py-1 text-[11px] font-medium text-accent-text hover:opacity-90"
                        >
                          <Eye className="h-3 w-3" />
                          Preview & approve
                        </button>
                      </div>
                      <pre className="overflow-x-auto text-[10px] font-mono text-text-muted">
                        {JSON.stringify(op.params, null, 2)}
                      </pre>
                    </div>
                  ))}
                </div>
              )}

              {plan.unsupported_requests.length > 0 && (
                <p className="text-[12px] text-text-muted">
                  <strong>Unsupported:</strong> {plan.unsupported_requests.join("; ")}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  Activity,
  AlertTriangle,
  Bug,
  CheckCircle2,
  Clock,
  DollarSign,
  Download,
  FlaskConical,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  MODEL_PRICING_PER_1M,
  clearTelemetryEvents,
  listEvalRuns,
  listTelemetryEvents,
  percentile,
  runBrowserEvalSuite,
  statusBadgeTone,
} from "@/lib/observability";
import type { EvalRunRecord, TelemetryCategory, TelemetryEvent } from "@/lib/local-db";
import { triggerDownload } from "@/lib/local-engine";
import { useAppStore } from "@/lib/store";

type TabKey = "overview" | "evals" | "llmops" | "timings" | "debug";

const CATEGORY_COLORS: Record<string, string> = {
  engine: "#0f766e",
  upload: "#1d4ed8",
  export: "#0369a1",
  ai: "#6d28d9",
  eval: "#15803d",
  security: "#b45309",
};

export default function ObservabilityPage() {
  const { monthlyBudgetUsd, setMonthlyBudgetUsd } = useAppStore();
  const [tab, setTab] = useState<TabKey>("overview");
  const [events, setEvents] = useState<TelemetryEvent[]>([]);
  const [evalRuns, setEvalRuns] = useState<EvalRunRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [runningEval, setRunningEval] = useState(false);

  // Filters for Debug Trace
  const [catFilter, setCatFilter] = useState<TelemetryCategory | "all" | "error">("all");
  const [search, setSearch] = useState("");
  const [selectedEvent, setSelectedEvent] = useState<TelemetryEvent | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [ev, er] = await Promise.all([listTelemetryEvents(300), listEvalRuns()]);
      setEvents(ev);
      setEvalRuns(er);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  };

  const handleRunEval = async () => {
    setRunningEval(true);
    try {
      const run = await runBrowserEvalSuite();
      await load();
      setTab("evals");
      showToast(`Eval suite finished: ${run.passed}/${run.total} passed (${run.pass_rate_pct}%) in ${run.duration_ms} ms.`);
    } finally {
      setRunningEval(false);
    }
  };

  const handleExportDiagnostics = () => {
    const payload = {
      exported_at: new Date().toISOString(),
      environment: "browser-local",
      event_count: events.length,
      eval_runs: evalRuns,
      events,
    };
    triggerDownload(
      JSON.stringify(payload, null, 2),
      `sheetpilot_diagnostics_${new Date().toISOString().slice(0, 10)}.json`,
      "application/json",
    );
    showToast("Exported diagnostics bundle.");
  };

  const handleClear = async () => {
    if (!window.confirm("Clear all locally recorded telemetry events? (Datasets & eval runs are kept.)")) return;
    await clearTelemetryEvents();
    await load();
    showToast("Telemetry logs cleared.");
  };

  // Aggregated Metrics (100% real from IndexedDB)
  const metrics = useMemo(() => {
    const durations = events.map((e) => e.duration_ms);
    const errors = events.filter((e) => e.status === "error");
    const aiEvents = events.filter((e) => e.category === "ai");
    const totalTokensIn = aiEvents.reduce((s, e) => s + (e.tokens_in ?? 0), 0);
    const totalTokensOut = aiEvents.reduce((s, e) => s + (e.tokens_out ?? 0), 0);
    const totalCostUsd = aiEvents.reduce((s, e) => s + (e.cost_usd ?? 0), 0);
    const totalDurationMs = events.reduce((s, e) => s + e.duration_ms, 0);

    const byCatMap = new Map<string, { category: string; count: number; totalMs: number; errors: number }>();
    for (const e of events) {
      const curr = byCatMap.get(e.category) ?? { category: e.category, count: 0, totalMs: 0, errors: 0 };
      curr.count += 1;
      curr.totalMs = Number((curr.totalMs + e.duration_ms).toFixed(2));
      if (e.status === "error") curr.errors += 1;
      byCatMap.set(e.category, curr);
    }

    const byOpMap = new Map<string, { name: string; category: string; count: number; totalMs: number; maxMs: number; durations: number[] }>();
    for (const e of events) {
      const curr = byOpMap.get(e.name) ?? { name: e.name, category: e.category, count: 0, totalMs: 0, maxMs: 0, durations: [] };
      curr.count += 1;
      curr.totalMs = Number((curr.totalMs + e.duration_ms).toFixed(2));
      curr.maxMs = Math.max(curr.maxMs, e.duration_ms);
      curr.durations.push(e.duration_ms);
      byOpMap.set(e.name, curr);
    }

    const timingsRanking = Array.from(byOpMap.values())
      .map((op) => ({
        ...op,
        avgMs: Number((op.totalMs / op.count).toFixed(2)),
        p95Ms: percentile(op.durations, 95),
      }))
      .sort((a, b) => b.totalMs - a.totalMs)
      .slice(0, 12);

    const byModelMap = new Map<string, { model: string; calls: number; tokensIn: number; tokensOut: number; costUsd: number; totalMs: number; errors: number }>();
    for (const e of aiEvents) {
      const m = e.model || "unknown";
      const curr = byModelMap.get(m) ?? { model: m, calls: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, totalMs: 0, errors: 0 };
      curr.calls += 1;
      curr.tokensIn += e.tokens_in ?? 0;
      curr.tokensOut += e.tokens_out ?? 0;
      curr.costUsd += e.cost_usd ?? 0;
      curr.totalMs += e.duration_ms;
      if (e.status === "error") curr.errors += 1;
      byModelMap.set(m, curr);
    }

    return {
      totalEvents: events.length,
      errorCount: errors.length,
      errorRatePct: events.length ? Number(((errors.length / events.length) * 100).toFixed(1)) : 0,
      p50Ms: percentile(durations, 50),
      p95Ms: percentile(durations, 95),
      p99Ms: percentile(durations, 99),
      totalDurationMs: Number(totalDurationMs.toFixed(1)),
      totalTokensIn,
      totalTokensOut,
      totalCostUsd,
      aiCalls: aiEvents.length,
      byCategory: Array.from(byCatMap.values()).sort((a, b) => b.totalMs - a.totalMs),
      timingsRanking,
      byModel: Array.from(byModelMap.values()),
      recentErrors: errors.slice(0, 8),
      aiEvents,
    };
  }, [events]);

  const latestEval = evalRuns[0] ?? null;
  const budgetPct = Math.min(100, monthlyBudgetUsd > 0 ? (metrics.totalCostUsd / monthlyBudgetUsd) * 100 : 0);

  const filteredEvents = useMemo(() => {
    return events.filter((e) => {
      if (catFilter === "error" && e.status !== "error") return false;
      if (catFilter !== "all" && catFilter !== "error" && e.category !== catFilter) return false;
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        return (
          e.name.toLowerCase().includes(q) ||
          e.category.toLowerCase().includes(q) ||
          (e.error_message ?? "").toLowerCase().includes(q) ||
          (e.model ?? "").toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [events, catFilter, search]);

  const tabs: { key: TabKey; label: string; icon: React.ComponentType<{ className?: string }>; badge?: number }[] = [
    { key: "overview", label: "Overview", icon: Activity },
    { key: "evals", label: "Evals", icon: FlaskConical, badge: latestEval ? latestEval.total : undefined },
    { key: "llmops", label: "LLMOps & Cost", icon: DollarSign, badge: metrics.aiCalls || undefined },
    { key: "timings", label: "What Took What", icon: Clock },
    { key: "debug", label: "Debug Trace", icon: Bug, badge: metrics.errorCount || undefined },
  ];

  return (
    <div className="mx-auto max-w-[1440px] px-4 py-8 sm:px-6 space-y-6">
      {toast && (
        <div
          role="status"
          className="fixed bottom-5 right-5 z-50 rounded-card border border-accent/40 bg-bg-elevated px-4 py-2.5 text-[13px] font-medium text-text-primary shadow-elevated"
        >
          {toast}
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <div className="inline-flex items-center gap-1.5 rounded-full border border-border bg-bg-surface px-3 py-1 text-[12px] font-medium text-text-secondary mb-2.5">
            <ShieldCheck className="h-3.5 w-3.5 text-status-success" />
            <span>Zero PII logged · Local IndexedDB telemetry</span>
          </div>
          <h1 className="text-[26px] sm:text-[30px] font-semibold tracking-[-0.025em] text-text-primary">
            Observability, Evals & LLMOps
          </h1>
          <p className="mt-1 text-[14px] text-text-secondary max-w-2xl">
            Real execution timings, evaluation benchmarks, Gemini token &amp; USD cost tracking, error traces, and step-by-step latency waterfalls — zero fake metrics.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={load}
            className="inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-surface px-3 py-2 text-[12px] font-medium text-text-primary hover:bg-bg-subtle"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          <button
            type="button"
            onClick={handleExportDiagnostics}
            className="inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-surface px-3 py-2 text-[12px] font-medium text-text-primary hover:bg-bg-subtle"
          >
            <Download className="h-3.5 w-3.5" />
            Diagnostics JSON
          </button>
          {events.length > 0 && (
            <button
              type="button"
              onClick={handleClear}
              className="inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-surface px-3 py-2 text-[12px] font-medium text-text-secondary hover:bg-status-dangerSoft hover:text-status-danger"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Clear
            </button>
          )}
          <button
            type="button"
            disabled={runningEval}
            onClick={handleRunEval}
            className="inline-flex items-center gap-1.5 rounded-control bg-accent px-4 py-2 text-[12px] font-medium text-text-inverse hover:bg-accent-hover disabled:opacity-60 shadow-sm"
          >
            <Play className="h-3.5 w-3.5" />
            {runningEval ? "Running evals…" : "Run Eval Suite"}
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid gap-3 grid-cols-2 lg:grid-cols-5 tabular-nums">
        <div className="rounded-card border border-border bg-bg-surface p-4 shadow-surface">
          <span className="text-[11px] font-medium uppercase tracking-[0.04em] text-text-muted">Recorded Events</span>
          <b className="mt-1 block text-[24px] font-semibold text-text-primary">{metrics.totalEvents}</b>
          <span className="text-[11px] text-text-muted">{metrics.totalDurationMs} ms total compute</span>
        </div>
        <div className="rounded-card border border-border bg-bg-surface p-4 shadow-surface">
          <span className="text-[11px] font-medium uppercase tracking-[0.04em] text-text-muted">Error Rate</span>
          <b className={`mt-1 block text-[24px] font-semibold ${metrics.errorCount > 0 ? "text-status-danger" : "text-status-success"}`}>
            {metrics.errorRatePct}%
          </b>
          <span className="text-[11px] text-text-muted">{metrics.errorCount} failed event(s)</span>
        </div>
        <div className="rounded-card border border-border bg-bg-surface p-4 shadow-surface">
          <span className="text-[11px] font-medium uppercase tracking-[0.04em] text-text-muted">P95 Latency</span>
          <b className="mt-1 block text-[24px] font-semibold text-text-primary">{metrics.p95Ms} ms</b>
          <span className="text-[11px] text-text-muted">P50 {metrics.p50Ms} · P99 {metrics.p99Ms} ms</span>
        </div>
        <div className="rounded-card border border-border bg-bg-surface p-4 shadow-surface">
          <span className="text-[11px] font-medium uppercase tracking-[0.04em] text-text-muted">Estimated LLM Cost</span>
          <b className="mt-1 block text-[24px] font-semibold text-text-primary">
            ${metrics.totalCostUsd.toFixed(4)}
          </b>
          <span className="text-[11px] text-text-muted">{(metrics.totalTokensIn + metrics.totalTokensOut).toLocaleString()} tokens</span>
        </div>
        <div className="rounded-card border border-border bg-bg-surface p-4 shadow-surface col-span-2 lg:col-span-1">
          <span className="text-[11px] font-medium uppercase tracking-[0.04em] text-text-muted">Latest Eval Suite</span>
          <b className={`mt-1 block text-[24px] font-semibold ${latestEval ? (latestEval.pass_rate_pct === 100 ? "text-status-success" : "text-status-warn") : "text-text-muted"}`}>
            {latestEval ? `${latestEval.pass_rate_pct}%` : "—"}
          </b>
          <span className="text-[11px] text-text-muted">
            {latestEval ? `${latestEval.passed}/${latestEval.total} passed` : "Click Run Eval Suite"}
          </span>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 overflow-x-auto border-b border-border pb-px">
        {tabs.map((t) => {
          const Icon = t.icon;
          const active = tab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => setTab(t.key)}
              className={`relative inline-flex items-center gap-1.5 px-3.5 py-2.5 text-[13px] font-medium whitespace-nowrap transition-colors ${
                active ? "text-accent-text" : "text-text-secondary hover:text-text-primary"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span>{t.label}</span>
              {t.badge !== undefined && t.badge > 0 && (
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums leading-none ${
                    t.key === "debug" ? "bg-status-dangerSoft text-status-danger" : "bg-bg-subtle text-text-muted"
                  }`}
                >
                  {t.badge}
                </span>
              )}
              {active && <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-accent" />}
            </button>
          );
        })}
      </div>

      {loading ? (
        <div className="h-64 rounded-card border border-border bg-bg-surface animate-pulse" />
      ) : (
        <>
          {/* OVERVIEW */}
          {tab === "overview" && (
            <div className="grid gap-5 lg:grid-cols-3">
              <div className="lg:col-span-2 rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-4">
                <div>
                  <h2 className="text-[16px] font-semibold text-text-primary">Time Spent by Subsystem (ms)</h2>
                  <p className="text-[12px] text-text-muted">Measured cumulative runtime across every real action recorded in this browser.</p>
                </div>
                {metrics.byCategory.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-14 text-center">
                    <Sparkles className="h-7 w-7 text-text-muted mb-2" />
                    <p className="text-[14px] font-medium text-text-primary">No telemetry recorded yet</p>
                    <p className="mt-1 text-[12px] text-text-secondary max-w-sm">
                      Upload a dataset, run a transformation, or click <strong>Run Eval Suite</strong> above to populate live measurements.
                    </p>
                  </div>
                ) : (
                  <div className="h-[260px] w-full">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={metrics.byCategory}>
                        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-subtle)" />
                        <XAxis dataKey="category" tick={{ fontSize: 12, fill: "var(--color-text-muted)" }} />
                        <YAxis tick={{ fontSize: 11, fill: "var(--color-text-muted)" }} />
                        <Tooltip contentStyle={{ backgroundColor: "var(--color-bg-elevated)", borderColor: "var(--color-border-default)", borderRadius: 8 }} />
                        <Bar dataKey="totalMs" name="Total ms" radius={[6, 6, 0, 0]}>
                          {metrics.byCategory.map((entry) => (
                            <Cell key={entry.category} fill={CATEGORY_COLORS[entry.category] ?? "#0f766e"} />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>

              <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-3">
                <h2 className="text-[16px] font-semibold text-text-primary">Recent Errors &amp; Blocks</h2>
                {metrics.recentErrors.length === 0 ? (
                  <div className="rounded-control bg-status-successSoft p-4 text-[13px] text-status-success flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>Zero errors recorded in current logs.</span>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {metrics.recentErrors.map((e) => (
                      <button
                        key={e.id}
                        type="button"
                        onClick={() => setSelectedEvent(e)}
                        className="w-full rounded-control border border-status-danger/30 bg-status-dangerSoft/60 p-3 text-left text-[12px] hover:opacity-90"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-status-danger truncate">{e.name}</span>
                          <span className="tabular-nums text-[10px] text-text-muted shrink-0">{e.duration_ms} ms</span>
                        </div>
                        <p className="mt-1 text-text-primary line-clamp-2">{e.error_message || "Unknown error"}</p>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* EVALS */}
          {tab === "evals" && (
            <div className="space-y-5">
              {!latestEval ? (
                <div className="rounded-card border border-border bg-bg-surface p-10 text-center space-y-3">
                  <FlaskConical className="mx-auto h-8 w-8 text-accent-text" />
                  <h2 className="text-[17px] font-semibold text-text-primary">Run the live Safety &amp; Schema Eval Suite</h2>
                  <p className="text-[13px] text-text-secondary max-w-md mx-auto">
                    Tests valid plans, hallucinated operations, SQL-injection params, extra unknown parameters, drop-all-columns guards, and prompt-injection detection directly against <code className="font-mono">registry.json</code>.
                  </p>
                  <button
                    type="button"
                    onClick={handleRunEval}
                    className="inline-flex items-center gap-1.5 rounded-control bg-accent px-4 py-2 text-[13px] font-medium text-text-inverse hover:bg-accent-hover"
                  >
                    <Play className="h-4 w-4" />
                    Run 11 eval checks now
                  </button>
                </div>
              ) : (
                <>
                  <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h2 className="text-[16px] font-semibold text-text-primary">
                          Latest Run — {latestEval.passed}/{latestEval.total} passed ({latestEval.pass_rate_pct}%)
                        </h2>
                        <p className="text-[12px] text-text-muted font-mono">
                          {new Date(latestEval.ts).toLocaleString()} · total {latestEval.duration_ms} ms
                        </p>
                      </div>
                      <span className={`rounded-full px-3 py-1 text-[12px] font-semibold ${latestEval.failed === 0 ? "bg-status-successSoft text-status-success" : "bg-status-dangerSoft text-status-danger"}`}>
                        {latestEval.failed === 0 ? "ALL CHECKS PASSED" : `${latestEval.failed} FAILED`}
                      </span>
                    </div>

                    <div className="overflow-x-auto rounded-card border border-border">
                      <table className="w-full text-left text-[12px] border-collapse">
                        <thead className="bg-bg-subtle">
                          <tr>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Case ID</th>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Category</th>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Expected</th>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Actual</th>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Time</th>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border-subtle">
                          {latestEval.results.map((r) => (
                            <tr key={r.id}>
                              <td className="px-3 py-2 font-mono font-medium text-text-primary">{r.id}</td>
                              <td className="px-3 py-2 text-text-secondary">{r.category}</td>
                              <td className="px-3 py-2 font-mono text-text-muted">{r.expected}</td>
                              <td className="px-3 py-2 font-mono text-text-primary">{r.actual}</td>
                              <td className="px-3 py-2 font-mono tabular-nums text-text-muted">{r.duration_ms} ms</td>
                              <td className="px-3 py-2">
                                <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${r.passed ? "bg-status-successSoft text-status-success" : "bg-status-dangerSoft text-status-danger"}`}>
                                  {r.passed ? "PASS" : "FAIL"}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {evalRuns.length > 1 && (
                    <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-2">
                      <h3 className="text-[14px] font-semibold text-text-primary">Run History ({evalRuns.length})</h3>
                      <div className="divide-y divide-border-subtle text-[12px] tabular-nums">
                        {evalRuns.map((run) => (
                          <div key={run.id} className="flex items-center justify-between py-2">
                            <span className="font-mono text-text-secondary">{new Date(run.ts).toLocaleString()}</span>
                            <span>
                              <strong>{run.passed}/{run.total}</strong> ({run.pass_rate_pct}%) · {run.duration_ms} ms
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* LLMOPS & COST */}
          {tab === "llmops" && (
            <div className="space-y-5">
              <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h2 className="text-[16px] font-semibold text-text-primary">Monthly Budget Guardrail</h2>
                    <p className="text-[12px] text-text-muted">Tracks estimated Gemini spend using published per-1M-token rates.</p>
                  </div>
                  <div className="flex items-center gap-2 text-[13px]">
                    <span className="text-text-secondary">Cap (USD):</span>
                    <input
                      type="number"
                      min="0.5"
                      step="0.5"
                      value={monthlyBudgetUsd}
                      onChange={(e) => setMonthlyBudgetUsd(Math.max(0.5, Number(e.target.value) || 5))}
                      className="w-24 rounded-control border border-border bg-bg-page px-2.5 py-1 text-[13px] font-mono tabular-nums"
                    />
                  </div>
                </div>

                <div className="space-y-1.5 tabular-nums">
                  <div className="flex justify-between text-[12px]">
                    <span className="font-medium text-text-primary">
                      Spent: <strong>${metrics.totalCostUsd.toFixed(5)}</strong>
                    </span>
                    <span className="text-text-muted">
                      {budgetPct.toFixed(2)}% of ${monthlyBudgetUsd.toFixed(2)} budget
                    </span>
                  </div>
                  <div className="h-2.5 w-full overflow-hidden rounded-full bg-bg-subtle">
                    <div
                      className={`h-full rounded-full transition-all ${
                        budgetPct >= 85 ? "bg-status-danger" : budgetPct >= 60 ? "bg-status-warn" : "bg-accent"
                      }`}
                      style={{ width: `${Math.max(metrics.totalCostUsd > 0 ? 1 : 0, budgetPct)}%` }}
                    />
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-3 pt-2">
                  {Object.entries(MODEL_PRICING_PER_1M).map(([model, p]) => (
                    <div key={model} className="rounded-control border border-border bg-bg-page p-3 text-[12px] tabular-nums">
                      <span className="block font-mono font-semibold text-text-primary">{model}</span>
                      <span className="text-text-muted">In: ${p.input}/1M · Out: ${p.output}/1M</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-3">
                <h2 className="text-[16px] font-semibold text-text-primary">Cost &amp; Token Breakdown by Model</h2>
                {metrics.byModel.length === 0 ? (
                  <p className="text-[13px] text-text-muted py-4">
                    No Gemini planner calls recorded yet. Add your key in Settings and draft a plan from any dataset&apos;s <strong>AI Plan</strong> drawer to measure real tokens, latency, and cost.
                  </p>
                ) : (
                  <div className="overflow-x-auto rounded-card border border-border">
                    <table className="w-full text-left text-[12px] border-collapse tabular-nums">
                      <thead className="bg-bg-subtle">
                        <tr>
                          <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Model</th>
                          <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Calls</th>
                          <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Errors</th>
                          <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Tokens In</th>
                          <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Tokens Out</th>
                          <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Avg Latency</th>
                          <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Est. Cost</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-subtle">
                        {metrics.byModel.map((m) => (
                          <tr key={m.model}>
                            <td className="px-3 py-2 font-mono font-semibold text-text-primary">{m.model}</td>
                            <td className="px-3 py-2">{m.calls}</td>
                            <td className={`px-3 py-2 ${m.errors > 0 ? "text-status-danger font-semibold" : ""}`}>{m.errors}</td>
                            <td className="px-3 py-2">{m.tokensIn.toLocaleString()}</td>
                            <td className="px-3 py-2">{m.tokensOut.toLocaleString()}</td>
                            <td className="px-3 py-2 font-mono">{(m.totalMs / m.calls).toFixed(0)} ms</td>
                            <td className="px-3 py-2 font-mono font-semibold text-accent-text">${m.costUsd.toFixed(6)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* WHAT TOOK WHAT (TIMINGS) */}
          {tab === "timings" && (
            <div className="space-y-5">
              <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-4">
                <div>
                  <h2 className="text-[16px] font-semibold text-text-primary">Operation Timing Waterfall (What Took What)</h2>
                  <p className="text-[12px] text-text-muted">Ranked by cumulative measured milliseconds across all operations.</p>
                </div>

                {metrics.timingsRanking.length === 0 ? (
                  <p className="text-[13px] text-text-muted py-6">No timings recorded yet. Import a CSV or run an operation to populate this waterfall.</p>
                ) : (
                  <>
                    <div className="h-[300px] w-full">
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={metrics.timingsRanking} layout="vertical" margin={{ left: 20, right: 20 }}>
                          <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-subtle)" />
                          <XAxis type="number" tick={{ fontSize: 11, fill: "var(--color-text-muted)" }} />
                          <YAxis type="category" dataKey="name" width={170} tick={{ fontSize: 11, fill: "var(--color-text-secondary)" }} />
                          <Tooltip contentStyle={{ backgroundColor: "var(--color-bg-elevated)", borderColor: "var(--color-border-default)", borderRadius: 8 }} />
                          <Bar dataKey="totalMs" name="Cumulative ms" radius={[0, 6, 6, 0]}>
                            {metrics.timingsRanking.map((row) => (
                              <Cell key={row.name} fill={CATEGORY_COLORS[row.category] ?? "#0f766e"} />
                            ))}
                          </Bar>
                        </BarChart>
                      </ResponsiveContainer>
                    </div>

                    <div className="overflow-x-auto rounded-card border border-border">
                      <table className="w-full text-left text-[12px] border-collapse tabular-nums">
                        <thead className="bg-bg-subtle">
                          <tr>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Operation</th>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Category</th>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Runs</th>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Avg</th>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">P95</th>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Max</th>
                            <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Total</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border-subtle">
                          {metrics.timingsRanking.map((op) => (
                            <tr key={op.name}>
                              <td className="px-3 py-2 font-mono font-semibold text-text-primary">{op.name}</td>
                              <td className="px-3 py-2 capitalize text-text-secondary">{op.category}</td>
                              <td className="px-3 py-2">{op.count}</td>
                              <td className="px-3 py-2 font-mono">{op.avgMs} ms</td>
                              <td className="px-3 py-2 font-mono">{op.p95Ms} ms</td>
                              <td className="px-3 py-2 font-mono">{op.maxMs} ms</td>
                              <td className="px-3 py-2 font-mono font-semibold text-accent-text">{op.totalMs} ms</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}

          {/* DEBUG TRACE */}
          {tab === "debug" && (
            <div className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex flex-wrap gap-1.5">
                  {(["all", "error", "ai", "engine", "upload", "export", "eval", "security"] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setCatFilter(f)}
                      className={`rounded-full border px-3 py-1 text-[11px] font-medium capitalize transition-colors ${
                        catFilter === f
                          ? "border-accent bg-accent-soft text-accent-text"
                          : "border-border bg-bg-surface text-text-secondary hover:bg-bg-subtle"
                      }`}
                    >
                      {f === "error" ? "Errors only" : f}
                    </button>
                  ))}
                </div>
                <div className="relative max-w-xs w-full">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filter trace logs…"
                    className="w-full rounded-control border border-border bg-bg-surface py-1.5 pl-8 pr-3 text-base sm:text-[12px]"
                  />
                </div>
              </div>

              <div className="overflow-x-auto rounded-card border border-border bg-bg-surface shadow-surface">
                <table className="w-full text-left text-[12px] border-collapse tabular-nums">
                  <thead className="bg-bg-subtle">
                    <tr>
                      <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Time</th>
                      <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Category</th>
                      <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Event</th>
                      <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Status</th>
                      <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Duration</th>
                      <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Rows / Cost</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border-subtle">
                    {filteredEvents.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-4 py-8 text-center text-text-muted">
                          No trace events match this filter.
                        </td>
                      </tr>
                    ) : (
                      filteredEvents.map((ev) => (
                        <tr
                          key={ev.id}
                          onClick={() => setSelectedEvent(ev)}
                          className="cursor-pointer hover:bg-bg-subtle/60 transition-colors"
                        >
                          <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-text-muted">
                            {new Date(ev.ts).toLocaleTimeString()}
                          </td>
                          <td className="px-3 py-2 capitalize text-text-secondary">{ev.category}</td>
                          <td className="px-3 py-2 font-mono font-medium text-text-primary">{ev.name}</td>
                          <td className="px-3 py-2">
                            <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${statusBadgeTone(ev.status)}`}>
                              {ev.status}
                            </span>
                          </td>
                          <td className="px-3 py-2 font-mono text-text-primary">{ev.duration_ms} ms</td>
                          <td className="px-3 py-2 font-mono text-[11px] text-text-muted">
                            {ev.cost_usd ? `$${ev.cost_usd.toFixed(6)}` : ev.rows_processed !== undefined ? `${ev.rows_processed.toLocaleString()} rows` : "—"}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* Trace Inspector Drawer */}
      {selectedEvent && (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-[1px]"
          role="dialog"
          aria-modal="true"
          aria-label="Inspect trace event"
        >
          <div className="contain-scroll flex h-full w-full max-w-md flex-col border-l border-border bg-bg-surface shadow-elevated">
            <div className="flex items-center justify-between border-b border-border px-5 py-4">
              <div>
                <h2 className="font-mono text-[14px] font-semibold text-text-primary">{selectedEvent.name}</h2>
                <p className="text-[11px] text-text-muted">{new Date(selectedEvent.ts).toLocaleString()}</p>
              </div>
              <button type="button" onClick={() => setSelectedEvent(null)} aria-label="Close" className="rounded-control p-1.5 text-text-muted hover:bg-bg-subtle">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="contain-scroll flex-1 overflow-y-auto p-5 space-y-4">
              {selectedEvent.error_message && (
                <div className="flex items-start gap-2 rounded-card border border-status-danger/30 bg-status-dangerSoft p-3 text-[12px] text-status-danger">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{selectedEvent.error_message}</span>
                </div>
              )}
              <pre className="overflow-x-auto rounded-card border border-border bg-bg-page p-4 font-mono text-[11px] text-text-primary">
                {JSON.stringify(selectedEvent, null, 2)}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

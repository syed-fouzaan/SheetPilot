"use client";

import React, { useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Play, Terminal } from "lucide-react";
import { analyzeLocalVersion, runLocalReadonlyQuery } from "@/lib/local-engine";
import type { LocalVersionRecord } from "@/lib/local-db";
import type { CellValue } from "@/lib/types";

const CHART_PALETTE = ["#0f766e", "#1d4ed8", "#b45309", "#6d28d9", "#be123c", "#0369a1"];

export function AnalysisPanel({ version }: { version: LocalVersionRecord }) {
  const numCols = useMemo(
    () =>
      version.profile.columns
        .filter((c) => c.numeric_stats !== null)
        .map((c) => c.name),
    [version],
  );

  const [chartType, setChartType] = useState<"bar" | "line" | "pie" | "histogram" | "scatter" | "box">("bar");
  const [groupBy, setGroupBy] = useState(version.columns[0] ?? "");
  const [metric, setMetric] = useState(numCols[0] ?? "");
  const [agg, setAgg] = useState("sum");
  const [scatterX, setScatterX] = useState(numCols[0] ?? version.columns[0] ?? "");
  const [scatterY, setScatterY] = useState(numCols[1] ?? numCols[0] ?? version.columns[0] ?? "");

  // Read-only Query panel
  const [sql, setSql] = useState(`SELECT * FROM dataset LIMIT 15`);
  const [queryResult, setQueryResult] = useState<{
    columns: string[];
    rows: Record<string, CellValue>[];
    row_count: number;
    truncated: boolean;
  } | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);

  const grouped = useMemo(
    () =>
      analyzeLocalVersion(version, "group_by", {
        groupBy,
        metric: metric || undefined,
        agg: metric ? agg : "count",
      }),
    [version, groupBy, metric, agg],
  );

  const histogram = useMemo(
    () =>
      metric
        ? analyzeLocalVersion(version, "histogram", { column: metric, bins: 8 })
        : { kind: "histogram", bins: [] as { range: string; count: number }[] },
    [version, metric],
  );

  const boxStats = useMemo(
    () =>
      metric ? analyzeLocalVersion(version, "box_plot", { column: metric }) : { kind: "box_plot", stats: null },
    [version, metric],
  );

  const corr = useMemo(() => analyzeLocalVersion(version, "correlation", {}), [version]);

  const scatterData = useMemo(() => {
    return version.rows
      .map((r) => ({ x: Number(r[scatterX]), y: Number(r[scatterY]) }))
      .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
      .slice(0, 200);
  }, [version, scatterX, scatterY]);

  const handleRunQuery = () => {
    setQueryError(null);
    try {
      setQueryResult(runLocalReadonlyQuery(version, sql));
    } catch (e) {
      setQueryResult(null);
      setQueryError(e instanceof Error ? e.message : "Query error.");
    }
  };

  return (
    <div className="space-y-6">
      {/* Chart Studio Card */}
      <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between mb-5">
          <div>
            <h2 className="text-[16px] font-semibold text-text-primary">Analysis Studio</h2>
            <p className="text-[12px] text-text-muted mt-0.5">
              All values computed deterministically from <span className="font-mono">v{version.version_no}</span>.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 rounded-control bg-bg-subtle p-1">
            {(["bar", "line", "pie", "histogram", "scatter", "box"] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setChartType(t)}
                className={`rounded-[6px] px-3 py-1.5 text-[12px] font-medium capitalize transition-colors ${
                  chartType === t
                    ? "bg-bg-surface text-text-primary shadow-sm"
                    : "text-text-secondary hover:text-text-primary"
                }`}
              >
                {t}
              </button>
            ))}
          </div>
        </div>

        {/* Chart Controls */}
        <div className="grid gap-3 sm:grid-cols-3 mb-6">
          {(chartType === "bar" || chartType === "line" || chartType === "pie") && (
            <>
              <div>
                <label className="block text-[11px] font-medium text-text-muted uppercase tracking-[0.04em] mb-1">Group by</label>
                <select value={groupBy} onChange={(e) => setGroupBy(e.target.value)} className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-[13px] font-mono">
                  {version.columns.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-medium text-text-muted uppercase tracking-[0.04em] mb-1">Metric</label>
                <select value={metric} onChange={(e) => setMetric(e.target.value)} className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-[13px] font-mono">
                  <option value="">(Row count)</option>
                  {numCols.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-medium text-text-muted uppercase tracking-[0.04em] mb-1">Aggregation</label>
                <select value={agg} onChange={(e) => setAgg(e.target.value)} disabled={!metric} className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-[13px] disabled:opacity-50">
                  <option value="sum">Sum</option>
                  <option value="avg">Average</option>
                  <option value="median">Median</option>
                  <option value="min">Min</option>
                  <option value="max">Max</option>
                  <option value="count">Count</option>
                </select>
              </div>
            </>
          )}
          {(chartType === "histogram" || chartType === "box") && (
            <div>
              <label className="block text-[11px] font-medium text-text-muted uppercase tracking-[0.04em] mb-1">Numeric column</label>
              <select value={metric} onChange={(e) => setMetric(e.target.value)} className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-[13px] font-mono">
                {numCols.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </div>
          )}
          {chartType === "scatter" && (
            <>
              <div>
                <label className="block text-[11px] font-medium text-text-muted uppercase tracking-[0.04em] mb-1">X Axis</label>
                <select value={scatterX} onChange={(e) => setScatterX(e.target.value)} className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-[13px] font-mono">
                  {numCols.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-medium text-text-muted uppercase tracking-[0.04em] mb-1">Y Axis</label>
                <select value={scatterY} onChange={(e) => setScatterY(e.target.value)} className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-[13px] font-mono">
                  {numCols.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </div>
            </>
          )}
        </div>

        {/* Chart Area */}
        <div className="h-[320px] w-full">
          {chartType === "bar" && (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={(grouped as { series: { label: string; value: number }[] }).series}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-subtle)" />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: "var(--color-text-muted)" }} />
                <YAxis tick={{ fontSize: 11, fill: "var(--color-text-muted)" }} />
                <Tooltip contentStyle={{ backgroundColor: "var(--color-bg-elevated)", borderColor: "var(--color-border-default)", borderRadius: 8 }} />
                <Bar dataKey="value" fill="#0f766e" radius={[6, 6, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          )}
          {chartType === "line" && (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={(grouped as { series: { label: string; value: number }[] }).series}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-subtle)" />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: "var(--color-text-muted)" }} />
                <YAxis tick={{ fontSize: 11, fill: "var(--color-text-muted)" }} />
                <Tooltip contentStyle={{ backgroundColor: "var(--color-bg-elevated)", borderColor: "var(--color-border-default)", borderRadius: 8 }} />
                <Line type="monotone" dataKey="value" stroke="#0f766e" strokeWidth={2.5} dot={{ r: 4 }} />
              </LineChart>
            </ResponsiveContainer>
          )}
          {chartType === "pie" && (
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={(grouped as { series: { label: string; value: number }[] }).series.slice(0, 8)}
                  dataKey="value"
                  nameKey="label"
                  cx="50%"
                  cy="50%"
                  outerRadius={110}
                  label
                >
                  {(grouped as { series: { label: string; value: number }[] }).series.slice(0, 8).map((_, idx) => (
                    <Cell key={idx} fill={CHART_PALETTE[idx % CHART_PALETTE.length]} />
                  ))}
                </Pie>
                <Tooltip contentStyle={{ backgroundColor: "var(--color-bg-elevated)", borderColor: "var(--color-border-default)", borderRadius: 8 }} />
              </PieChart>
            </ResponsiveContainer>
          )}
          {chartType === "histogram" && (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={(histogram as { bins: { range: string; count: number }[] }).bins}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-subtle)" />
                <XAxis dataKey="range" tick={{ fontSize: 11, fill: "var(--color-text-muted)" }} />
                <YAxis tick={{ fontSize: 11, fill: "var(--color-text-muted)" }} />
                <Tooltip contentStyle={{ backgroundColor: "var(--color-bg-elevated)", borderColor: "var(--color-border-default)", borderRadius: 8 }} />
                <Bar dataKey="count" fill="#1d4ed8" radius={[6, 6, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          )}
          {chartType === "scatter" && (
            <ResponsiveContainer width="100%" height="100%">
              <ScatterChart>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border-subtle)" />
                <XAxis type="number" dataKey="x" name={scatterX} tick={{ fontSize: 11, fill: "var(--color-text-muted)" }} />
                <YAxis type="number" dataKey="y" name={scatterY} tick={{ fontSize: 11, fill: "var(--color-text-muted)" }} />
                <Tooltip cursor={{ strokeDasharray: "3 3" }} contentStyle={{ backgroundColor: "var(--color-bg-elevated)", borderColor: "var(--color-border-default)", borderRadius: 8 }} />
                <Scatter data={scatterData} fill="#0f766e" />
              </ScatterChart>
            </ResponsiveContainer>
          )}
          {chartType === "box" && (
            <div className="flex h-full items-center justify-center">
              {(boxStats as { stats: { min: number; q1: number; median: number; q3: number; max: number; mean: number; count: number } | null }).stats ? (
                <div className="grid w-full max-w-2xl grid-cols-2 sm:grid-cols-3 gap-3 tabular-nums">
                  {Object.entries((boxStats as { stats: Record<string, number> }).stats).map(([k, v]) => (
                    <div key={k} className="rounded-card border border-border bg-bg-page p-4">
                      <span className="block text-[11px] uppercase tracking-[0.05em] text-text-muted">{k}</span>
                      <span className="mt-1 block text-[20px] font-semibold text-text-primary">{v}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-[13px] text-text-muted">No numeric column available for box plot statistics.</p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Correlation Summary */}
      {(corr as { pairs?: { x: string; y: string; r: number | null }[] }).pairs &&
        (corr as { pairs: { x: string; y: string; r: number | null }[] }).pairs.length > 0 && (
          <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface">
            <h3 className="text-[15px] font-semibold text-text-primary mb-3">Pearson Correlation</h3>
            <div className="flex flex-wrap gap-2 tabular-nums">
              {(corr as { pairs: { x: string; y: string; r: number | null }[] }).pairs
                .filter((p) => p.x !== p.y)
                .map((p, idx) => (
                  <div key={idx} className="rounded-control border border-border bg-bg-page px-3 py-2 text-[12px]">
                    <span className="font-mono text-text-secondary">{p.x}</span>
                    <span className="mx-1.5 text-text-muted">×</span>
                    <span className="font-mono text-text-secondary">{p.y}</span>
                    <span className="ml-2 font-semibold text-accent-text">r = {p.r ?? "n/a"}</span>
                  </div>
                ))}
            </div>
          </div>
        )}

      {/* Read-only Query Panel */}
      <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface">
        <div className="flex items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-accent-text" />
            <h3 className="text-[15px] font-semibold text-text-primary">Read-only Query Panel</h3>
          </div>
          <span className="rounded-full bg-bg-subtle px-2.5 py-0.5 text-[11px] font-medium text-text-muted">
            SELECT only · No mutations
          </span>
        </div>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={sql}
            onChange={(e) => setSql(e.target.value)}
            className="flex-1 rounded-control border border-border bg-bg-page px-3 py-2 text-base sm:text-[13px] font-mono text-text-primary"
            placeholder="SELECT * FROM dataset WHERE segment = 'Enterprise' LIMIT 20"
          />
          <button
            type="button"
            onClick={handleRunQuery}
            className="inline-flex items-center justify-center gap-1.5 rounded-control bg-accent px-4 py-2 text-[13px] font-medium text-text-inverse hover:bg-accent-hover transition-colors shrink-0"
          >
            <Play className="h-3.5 w-3.5" />
            Run query
          </button>
        </div>
        {queryError && (
          <p className="mt-2.5 rounded-control bg-status-dangerSoft px-3 py-2 text-[12px] text-status-danger">{queryError}</p>
        )}
        {queryResult && (
          <div className="mt-3">
            <p className="text-[12px] text-text-muted mb-2 tabular-nums">
              Returned {queryResult.row_count} row(s){queryResult.truncated ? " (truncated)" : ""}.
            </p>
            <div className="overflow-x-auto rounded-control border border-border">
              <table className="w-full text-left text-[12px] border-collapse">
                <thead className="bg-bg-subtle">
                  <tr>
                    {queryResult.columns.map((c) => (
                      <th key={c} className="whitespace-nowrap border-b border-border px-3 py-1.5 font-mono font-medium text-text-secondary">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {queryResult.rows.map((r, idx) => (
                    <tr key={idx}>
                      {queryResult.columns.map((c) => (
                        <td key={c} className="whitespace-nowrap px-3 py-1.5 font-mono text-text-primary">
                          {r[c] === null || r[c] === "" ? <span className="text-text-muted italic">null</span> : String(r[c])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

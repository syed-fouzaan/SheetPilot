"use client";

import React, { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  BarChart3,
  CheckCircle2,
  Code2,
  Download,
  History,
  Redo2,
  Search,
  Sparkles,
  Table2,
  Undo2,
  Wand2,
} from "lucide-react";
import {
  exportLocalVersion,
  getLocalDatasetBundle,
  navigateLocalVersion,
} from "@/lib/local-engine";
import { computeHealthScore, healthBgClass } from "@/lib/health-score";
import type { LocalVersionRecord } from "@/lib/local-db";
import type {
  ColumnProfile,
  DatasetSummary,
  DatasetVersionMeta,
  OperationCall,
  OperationRecordMeta,
} from "@/lib/types";
import { OperationDrawer } from "@/components/OperationDrawer";
import { AnalysisPanel } from "@/components/AnalysisPanel";
import { AssistantPanel } from "@/components/AssistantPanel";
import { VersionGraph } from "@/components/VersionGraph";
import { CodeExportModal } from "@/components/CodeExportModal";
import { SafeAutoPlanModal } from "@/components/SafeAutoPlanModal";

function ColumnSparkline({ profile }: { profile?: ColumnProfile }) {
  if (!profile) return null;
  const pct = profile.completeness_pct;
  const barColor =
    pct >= 95 ? "bg-status-success" : pct >= 80 ? "bg-status-warn" : "bg-status-danger";
  const top = profile.top_values.slice(0, 6);
  const maxCnt = Math.max(1, ...top.map((t) => t.count));

  return (
    <div className="mt-1.5 space-y-1">
      {/* Mini frequency sparkline bars */}
      {top.length > 0 && (
        <div className="flex items-end gap-[2px] h-3.5" aria-hidden="true">
          {top.map((tv) => (
            <span
              key={tv.value}
              title={`${tv.value}: ${tv.count}`}
              className="flex-1 rounded-t-[1.5px] bg-accent/60 min-w-[3px]"
              style={{ height: `${Math.max(18, Math.round((tv.count / maxCnt) * 100))}%` }}
            />
          ))}
        </div>
      )}
      {/* Completeness health micro-bar */}
      <div className="h-[2px] w-full overflow-hidden rounded-full bg-border-subtle">
        <div className={`h-full ${barColor}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

type TabKey = "data" | "profile" | "issues" | "history" | "analysis";

function WorkbenchInner() {
  const searchParams = useSearchParams();
  const datasetId = searchParams.get("id") ?? "";

  const [loading, setLoading] = useState(true);
  const [summary, setSummary] = useState<DatasetSummary | null>(null);
  const [version, setVersion] = useState<LocalVersionRecord | null>(null);
  const [versions, setVersions] = useState<DatasetVersionMeta[]>([]);
  const [history, setHistory] = useState<OperationRecordMeta[]>([]);

  const [tab, setTab] = useState<TabKey>("data");
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [page, setPage] = useState(0);
  const PAGE_SIZE = 50;

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerOp, setDrawerOp] = useState<string | undefined>();
  const [drawerParams, setDrawerParams] = useState<Record<string, unknown> | undefined>();
  const [drawerChannel, setDrawerChannel] = useState<"ui" | "ai-confirmed">("ui");
  const [aiOpen, setAiOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [autoPlanOpen, setAutoPlanOpen] = useState(false);
  const [codeExportOpen, setCodeExportOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!datasetId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const bundle = await getLocalDatasetBundle(datasetId);
      if (bundle) {
        setSummary(bundle.summary);
        setVersion(bundle.version);
        setVersions(bundle.versions);
        setHistory(bundle.history);
      } else {
        setSummary(null);
        setVersion(null);
      }
    } finally {
      setLoading(false);
    }
  }, [datasetId]);

  useEffect(() => {
    load();
  }, [load]);

  // Wire global Cmd+K palette actions into the active dataset workbench
  useEffect(() => {
    const onOp = (e: Event) => {
      const detail = (e as CustomEvent<{ operation?: string }>).detail;
      if (detail?.operation) {
        setDrawerOp(detail.operation);
        setDrawerParams(undefined);
        setDrawerChannel("ui");
        setDrawerOpen(true);
      }
    };
    const onAutoPlan = () => setAutoPlanOpen(true);
    const onCodeExport = () => setCodeExportOpen(true);
    window.addEventListener("sp:open-operation", onOp);
    window.addEventListener("sp:open-autoplan", onAutoPlan);
    window.addEventListener("sp:open-code-export", onCodeExport);
    return () => {
      window.removeEventListener("sp:open-operation", onOp);
      window.removeEventListener("sp:open-autoplan", onAutoPlan);
      window.removeEventListener("sp:open-code-export", onCodeExport);
    };
  }, []);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 4000);
  };

  const health = useMemo(
    () => (version ? computeHealthScore(version.profile, version.issues) : null),
    [version],
  );

  const canUndo = Boolean(version?.parent_id);
  const canRedo = useMemo(
    () => (version ? versions.some((v) => v.parent_id === version.id) : false),
    [versions, version],
  );

  const handleNavigate = async (target: "undo" | "redo" | string) => {
    if (!datasetId) return;
    const moved = await navigateLocalVersion(datasetId, target);
    if (moved) {
      await load();
      showToast(`Moved to version v${moved.version_no} (${moved.label}).`);
    }
  };

  const openTransform = (op?: string, params?: Record<string, unknown>, channel: "ui" | "ai-confirmed" = "ui") => {
    setDrawerOp(op);
    setDrawerParams(params);
    setDrawerChannel(channel);
    setDrawerOpen(true);
  };

  const filteredRows = useMemo(() => {
    if (!version) return [];
    let rows = version.rows;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      rows = rows.filter((r) => version.columns.some((c) => String(r[c] ?? "").toLowerCase().includes(q)));
    }
    if (sortBy && version.columns.includes(sortBy)) {
      rows = [...rows].sort((a, b) => {
        const av = a[sortBy] ?? "";
        const bv = b[sortBy] ?? "";
        const an = Number(av), bn = Number(bv);
        let cmp = 0;
        if (av !== "" && bv !== "" && Number.isFinite(an) && Number.isFinite(bn)) cmp = an - bn;
        else cmp = String(av).localeCompare(String(bv));
        if (cmp !== 0) return sortDir === "desc" ? -cmp : cmp;
        return a.__row_id - b.__row_id;
      });
    }
    return rows;
  }, [version, search, sortBy, sortDir]);

  const pageCount = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const pagedRows = filteredRows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  if (loading) {
    return (
      <div className="mx-auto max-w-[1440px] px-4 py-10 sm:px-6 space-y-4">
        <div className="h-12 w-72 rounded-card bg-bg-surface animate-pulse" />
        <div className="h-96 rounded-card bg-bg-surface animate-pulse" />
      </div>
    );
  }

  if (!summary || !version) {
    return (
      <div className="mx-auto max-w-lg px-4 py-20 text-center">
        <h1 className="text-[20px] font-semibold text-text-primary">Dataset not found</h1>
        <p className="mt-2 text-[14px] text-text-secondary">
          This dataset may have been deleted from your browser storage.
        </p>
        <Link
          href="/"
          className="mt-5 inline-flex items-center gap-1.5 rounded-control bg-accent px-4 py-2 text-[13px] font-medium text-text-inverse hover:bg-accent-hover"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to workspace
        </Link>
      </div>
    );
  }

  const tabs: { key: TabKey; label: string; icon: React.ComponentType<{ className?: string }>; badge?: number }[] = [
    { key: "data", label: "Data", icon: Table2 },
    { key: "profile", label: "Profile", icon: CheckCircle2 },
    { key: "issues", label: "Issues", icon: AlertTriangle, badge: version.issues.length },
    { key: "history", label: "History", icon: History, badge: versions.length },
    { key: "analysis", label: "Analysis", icon: BarChart3 },
  ];

  return (
    <div className="mx-auto max-w-[1440px] px-4 py-5 sm:px-6 space-y-5">
      {toast && (
        <div
          role="status"
          className="fixed bottom-5 right-5 z-50 rounded-card border border-accent/40 bg-bg-elevated px-4 py-2.5 text-[13px] font-medium text-text-primary shadow-elevated"
        >
          {toast}
        </div>
      )}

      {/* Workbench Header */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex items-center gap-3 min-w-0">
          <Link
            href="/"
            aria-label="Back to workspace"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-control border border-border bg-bg-surface text-text-secondary hover:bg-bg-subtle"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <h1 className="truncate text-[20px] font-semibold tracking-[-0.02em] text-text-primary">
                {summary.name}
              </h1>
              <span className="shrink-0 rounded-full bg-bg-subtle border border-border px-2 py-0.5 font-mono text-[11px] font-medium text-text-secondary tabular-nums">
                v{version.version_no}
              </span>
              {health && (
                <button
                  type="button"
                  onClick={() => setTab("profile")}
                  title="View Data Health Scorecard"
                  className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold tabular-nums transition-opacity hover:opacity-85 ${healthBgClass(health.overall)}`}
                >
                  Health {health.overall} · {health.grade}
                </button>
              )}
            </div>
            <p className="mt-0.5 text-[12px] text-text-muted tabular-nums">
              {version.rows.length.toLocaleString()} rows · {version.columns.length} columns ·{" "}
              {version.profile.completeness_pct}% complete
              {version.issues.length > 0 && ` · ${version.issues.length} issue(s) need attention`}
            </p>
          </div>
        </div>

        {/* Actions Toolbar (single filled primary action per better-colors/better-layout) */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="inline-flex rounded-control border border-border bg-bg-surface overflow-hidden">
            <button
              type="button"
              disabled={!canUndo}
              onClick={() => handleNavigate("undo")}
              title="Undo to parent version"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[12px] font-medium text-text-primary hover:bg-bg-subtle disabled:opacity-35 border-r border-border"
            >
              <Undo2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Undo</span>
            </button>
            <button
              type="button"
              disabled={!canRedo}
              onClick={() => handleNavigate("redo")}
              title="Redo forward version"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[12px] font-medium text-text-primary hover:bg-bg-subtle disabled:opacity-35"
            >
              <Redo2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Redo</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => setAiOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-surface px-3 py-1.5 text-[12px] font-medium text-text-primary hover:bg-bg-subtle transition-colors"
          >
            <Sparkles className="h-3.5 w-3.5 text-accent-text" />
            <span>AI Plan</span>
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => setExportOpen((s) => !s)}
              className="inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-surface px-3 py-1.5 text-[12px] font-medium text-text-primary hover:bg-bg-subtle transition-colors"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Export</span>
            </button>
            {exportOpen && (
              <div
                onMouseLeave={() => setExportOpen(false)}
                className="absolute right-0 z-30 mt-1.5 w-52 rounded-card border border-border bg-bg-elevated p-1.5 shadow-elevated"
              >
                {([
                  { fmt: "csv", label: "CSV (formula-safe)" },
                  { fmt: "xlsx", label: "Excel (.xlsx, formula-safe)" },
                  { fmt: "json", label: "JSON array" },
                  { fmt: "html_report", label: "Health Scorecard (HTML/PDF)" },
                ] as const).map((item) => (
                  <button
                    key={item.fmt}
                    type="button"
                    onClick={() => {
                      exportLocalVersion(summary.name, version, item.fmt, { history });
                      setExportOpen(false);
                      showToast(`Exported ${item.label}.`);
                    }}
                    className="flex w-full items-center justify-between rounded-control px-3 py-2 text-left text-[12px] text-text-primary hover:bg-bg-subtle"
                  >
                    {item.label}
                  </button>
                ))}
                <div className="my-1 border-t border-border-subtle" />
                <button
                  type="button"
                  onClick={() => {
                    setExportOpen(false);
                    setCodeExportOpen(true);
                  }}
                  className="flex w-full items-center gap-2 rounded-control px-3 py-2 text-left text-[12px] font-medium text-accent-text hover:bg-accent-soft/50"
                >
                  <Code2 className="h-3.5 w-3.5" />
                  Export as SQL / Python
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => openTransform("remove_duplicates")}
            className="inline-flex items-center gap-1.5 rounded-control bg-accent px-3.5 py-1.5 text-[12px] font-medium text-text-inverse hover:bg-accent-hover transition-colors shadow-sm"
          >
            <Wand2 className="h-3.5 w-3.5" />
            <span>Transform</span>
          </button>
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
                    t.key === "issues"
                      ? "bg-status-warnSoft text-status-warn"
                      : "bg-bg-subtle text-text-muted"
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

      {/* TAB: DATA */}
      {tab === "data" && (
        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div className="relative flex-1 max-w-sm">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
              <input
                type="text"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(0);
                }}
                placeholder="Search rows…"
                className="w-full rounded-control border border-border bg-bg-surface py-1.5 pl-9 pr-3 text-base sm:text-[13px] text-text-primary"
              />
            </div>
            <div className="flex items-center gap-3 text-[12px] text-text-muted tabular-nums">
              <span>
                Showing {pagedRows.length} of {filteredRows.length.toLocaleString()} row(s)
              </span>
              {pageCount > 1 && (
                <div className="inline-flex items-center gap-1">
                  <button
                    type="button"
                    disabled={page === 0}
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                    className="rounded border border-border bg-bg-surface px-2 py-0.5 disabled:opacity-40"
                  >
                    Prev
                  </button>
                  <span className="px-1">
                    {page + 1}/{pageCount}
                  </span>
                  <button
                    type="button"
                    disabled={page + 1 >= pageCount}
                    onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
                    className="rounded border border-border bg-bg-surface px-2 py-0.5 disabled:opacity-40"
                  >
                    Next
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="overflow-auto rounded-card border border-border bg-bg-surface shadow-surface max-h-[64dvh]">
            <table className="w-full text-left text-[12px] border-collapse">
              <thead className="sticky top-0 z-10 bg-bg-subtle">
                <tr>
                  <th className="w-12 border-b border-r border-border px-2.5 py-2 text-right font-mono text-[11px] font-medium text-text-muted">
                    #
                  </th>
                  {version.columns.map((col) => {
                    const schema = version.schema.find((s) => s.name === col);
                    const colProf = version.profile.columns.find((cp) => cp.name === col);
                    const sorted = sortBy === col;
                    return (
                      <th
                        key={col}
                        onClick={() => {
                          if (sorted) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
                          else {
                            setSortBy(col);
                            setSortDir("asc");
                          }
                        }}
                        className="cursor-pointer select-none whitespace-nowrap border-b border-r border-border-subtle px-3 py-2 hover:bg-bg-hover transition-colors align-top min-w-[140px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-text-primary">{col}</span>
                          <span className="rounded bg-bg-surface px-1.5 py-0.5 font-mono text-[10px] text-text-muted border border-border-subtle">
                            {schema?.declared_type ?? "str"}
                            {sorted ? (sortDir === "asc" ? " ↑" : " ↓") : ""}
                          </span>
                        </div>
                        <ColumnSparkline profile={colProf} />
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {pagedRows.map((row) => (
                  <tr key={row.__row_id} className="hover:bg-bg-subtle/60 transition-colors">
                    <td className="border-r border-border-subtle px-2.5 py-1.5 text-right font-mono text-[11px] text-text-muted tabular-nums">
                      {row.__row_id}
                    </td>
                    {version.columns.map((col) => {
                      const val = row[col];
                      const isEmpty = val === null || val === undefined || String(val) === "";
                      const isBool = typeof val === "boolean";
                      return (
                        <td
                          key={col}
                          title={isEmpty ? undefined : String(val)}
                          className="whitespace-nowrap max-w-[240px] truncate border-r border-border-subtle/50 px-3 py-1.5 font-mono tabular-nums"
                        >
                          {isEmpty ? (
                            <span className="text-text-muted/70 italic">null</span>
                          ) : isBool ? (
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                val
                                  ? "bg-status-successSoft text-status-success"
                                  : "bg-status-dangerSoft text-status-danger"
                              }`}
                            >
                              {val ? "true" : "false"}
                            </span>
                          ) : (
                            <span className="text-text-primary">{String(val)}</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB: PROFILE */}
      {tab === "profile" && (
        <div className="space-y-4">
          {health && (
            <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
                <div>
                  <h2 className="text-[16px] font-semibold text-text-primary">Data Health Scorecard</h2>
                  <p className="text-[12px] text-text-muted mt-0.5">
                    Deterministic composite score across completeness, uniqueness, validity, and consistency.
                  </p>
                </div>
                <div className="flex items-center gap-3 shrink-0 tabular-nums">
                  <span className={`rounded-full px-3 py-1 text-[13px] font-bold ${healthBgClass(health.overall)}`}>
                    {health.overall} / 100 · Grade {health.grade}
                  </span>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {Object.values(health.subscores).map((sub) => (
                  <div key={sub.label} className="rounded-control border border-border bg-bg-page p-3 space-y-1.5">
                    <div className="flex items-center justify-between text-[12px]">
                      <span className="font-medium text-text-secondary">{sub.label}</span>
                      <span className="font-semibold tabular-nums text-text-primary">{sub.score}</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-subtle">
                      <div
                        className={`h-full rounded-full ${
                          sub.score >= 90 ? "bg-status-success" : sub.score >= 70 ? "bg-status-warn" : "bg-status-danger"
                        }`}
                        style={{ width: `${sub.score}%` }}
                      />
                    </div>
                    <p className="text-[11px] text-text-muted">{sub.detail}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-4 tabular-nums">
            {[
              { label: "Total rows", value: version.profile.row_count.toLocaleString() },
              { label: "Columns", value: version.profile.col_count },
              { label: "Overall completeness", value: `${version.profile.completeness_pct}%` },
              { label: "Exact duplicates", value: version.profile.exact_duplicate_count },
            ].map((kpi) => (
              <div key={kpi.label} className="rounded-card border border-border bg-bg-surface p-4 shadow-surface">
                <span className="block text-[11px] font-medium uppercase tracking-[0.04em] text-text-muted">
                  {kpi.label}
                </span>
                <span className="mt-1 block text-[24px] font-semibold text-text-primary">{kpi.value}</span>
              </div>
            ))}
          </div>

          <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
            {version.profile.columns.map((cp) => (
              <div key={cp.name} className="rounded-card border border-border bg-bg-surface p-4 shadow-surface space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="truncate font-mono text-[14px] font-semibold text-text-primary">{cp.name}</h3>
                    <span className="text-[11px] text-text-muted">
                      {cp.declared_type} · {cp.distinct_count} distinct
                    </span>
                  </div>
                  <span className="rounded-full bg-bg-subtle px-2 py-0.5 text-[11px] font-medium tabular-nums text-text-primary">
                    {cp.completeness_pct}%
                  </span>
                </div>

                <div className="h-1.5 w-full overflow-hidden rounded-full bg-bg-subtle">
                  <div
                    className={`h-full rounded-full ${
                      cp.completeness_pct >= 95
                        ? "bg-status-success"
                        : cp.completeness_pct >= 80
                        ? "bg-status-warn"
                        : "bg-status-danger"
                    }`}
                    style={{ width: `${cp.completeness_pct}%` }}
                  />
                </div>

                <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] tabular-nums text-text-secondary">
                  <span>Null: <strong className="text-text-primary">{cp.null_count}</strong></span>
                  <span>Empty: <strong className="text-text-primary">{cp.empty_count}</strong></span>
                  <span>Whitespace: <strong className="text-text-primary">{cp.whitespace_only_count}</strong></span>
                  <span>Sentinel: <strong className="text-text-primary">{cp.sentinel_count}</strong></span>
                </div>

                {cp.numeric_stats && (
                  <div className="rounded-control bg-bg-page p-2.5 grid grid-cols-3 gap-2 text-[11px] tabular-nums">
                    <div><span className="block text-text-muted">Min</span><strong className="text-text-primary">{cp.numeric_stats.min}</strong></div>
                    <div><span className="block text-text-muted">Median</span><strong className="text-text-primary">{cp.numeric_stats.median}</strong></div>
                    <div><span className="block text-text-muted">Max</span><strong className="text-text-primary">{cp.numeric_stats.max}</strong></div>
                    <div><span className="block text-text-muted">Mean</span><strong className="text-text-primary">{cp.numeric_stats.mean}</strong></div>
                    <div><span className="block text-text-muted">Std</span><strong className="text-text-primary">{cp.numeric_stats.std}</strong></div>
                    <div><span className="block text-text-muted">IQR</span><strong className="text-text-primary">{cp.numeric_stats.q1}–{cp.numeric_stats.q3}</strong></div>
                  </div>
                )}

                {cp.top_values.length > 0 && (
                  <div className="space-y-1">
                    <span className="block text-[10px] font-medium uppercase tracking-[0.04em] text-text-muted">Top values</span>
                    {cp.top_values.slice(0, 4).map((tv) => (
                      <div key={tv.value} className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="truncate font-mono text-text-secondary">{tv.value}</span>
                        <span className="shrink-0 tabular-nums text-text-muted">{tv.count}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB: ISSUES (Detection never alters data — PRD rule) */}
      {tab === "issues" && (
        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-card border border-border bg-bg-surface px-4 py-3 text-[13px] text-text-secondary">
            <span>
              <strong className="text-text-primary">Detection and correction are separate:</strong> SheetPilot never auto-fixes issues. Review findings individually or bundle safe fixes below.
            </span>
            {version.issues.length > 0 && (
              <button
                type="button"
                onClick={() => setAutoPlanOpen(true)}
                className="shrink-0 inline-flex items-center gap-1.5 rounded-control bg-accent px-3.5 py-1.5 text-[12px] font-medium text-text-inverse hover:bg-accent-hover transition-colors"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Safe Auto-Plan
              </button>
            )}
          </div>

          {version.issues.length === 0 ? (
            <div className="rounded-card border border-border bg-bg-surface p-10 text-center">
              <CheckCircle2 className="mx-auto h-8 w-8 text-status-success mb-2" />
              <h3 className="text-[16px] font-semibold text-text-primary">No data-quality issues detected</h3>
              <p className="mt-1 text-[13px] text-text-muted">Every rule in the SheetPilot quality catalog passed on v{version.version_no}.</p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {version.issues.map((issue) => (
                <div
                  key={issue.id}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-card border border-border bg-bg-surface p-4 shadow-surface"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                          issue.severity === "high"
                            ? "bg-status-dangerSoft text-status-danger"
                            : issue.severity === "warning"
                            ? "bg-status-warnSoft text-status-warn"
                            : "bg-status-infoSoft text-status-info"
                        }`}
                      >
                        {issue.rule}
                      </span>
                      <span className="font-mono text-[12px] font-medium text-text-primary">{issue.column}</span>
                      <span className="text-[11px] text-text-muted tabular-nums">({issue.count} affected)</span>
                    </div>
                    <p className="text-[13px] text-text-primary">{issue.summary}</p>
                    <p className="text-[11px] text-text-muted">
                      Method: {issue.method}
                      {issue.row_refs.length > 0 && (
                        <> · Sample rows: <span className="font-mono">{issue.row_refs.slice(0, 8).join(", ")}</span></>
                      )}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => openTransform(issue.suggested_operation, issue.suggested_params)}
                    className="shrink-0 inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-page px-3.5 py-2 text-[12px] font-medium text-text-primary hover:border-accent hover:text-accent-text transition-colors"
                  >
                    <Wand2 className="h-3.5 w-3.5" />
                    Preview fix
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB: HISTORY (Interactive SVG Branching Version DAG — never deletes!) */}
      {tab === "history" && (
        <div className="grid gap-5 lg:grid-cols-2">
          <VersionGraph versions={versions} onRestore={(vid) => handleNavigate(vid)} />

          <div className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-3">
            <h2 className="text-[15px] font-semibold text-text-primary">Operation audit trail</h2>
            <div className="space-y-2">
              {history.map((op) => (
                <div key={op.id} className="rounded-control border border-border bg-bg-page p-3 text-[12px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-text-primary">{op.op_name}</span>
                    <span className="rounded bg-bg-surface border border-border-subtle px-1.5 py-0.5 text-[10px] uppercase text-text-muted">
                      {op.actor_type}
                    </span>
                  </div>
                  <p className="mt-1 text-text-secondary tabular-nums">
                    Rows: {op.rows_before} → {op.rows_after} ({op.rows_affected} affected)
                  </p>
                  {op.plan_hash && (
                    <p className="mt-0.5 font-mono text-[10px] text-text-muted truncate">
                      plan_hash: {op.plan_hash}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* TAB: ANALYSIS */}
      {tab === "analysis" && <AnalysisPanel version={version} />}

      {/* Operation Drawer */}
      <OperationDrawer
        open={drawerOpen}
        datasetId={summary.id}
        version={version}
        initialOperation={drawerOp}
        initialParams={drawerParams}
        channel={drawerChannel}
        onClose={() => setDrawerOpen(false)}
        onCommitted={async (msg) => {
          await load();
          showToast(msg);
        }}
      />

      {/* Optional Gemini AI Assistant Drawer */}
      <AssistantPanel
        open={aiOpen}
        version={version}
        onClose={() => setAiOpen(false)}
        onPreviewPlan={(op: OperationCall) => openTransform(op.operation, op.params, "ai-confirmed")}
      />

      {/* Deterministic Safe Auto-Plan Modal */}
      <SafeAutoPlanModal
        open={autoPlanOpen}
        datasetId={summary.id}
        version={version}
        onClose={() => setAutoPlanOpen(false)}
        onCommitted={async (msg) => {
          await load();
          showToast(msg);
        }}
      />

      {/* Export Reproducible Pipeline Code (DuckDB SQL / Python) */}
      <CodeExportModal
        open={codeExportOpen}
        datasetName={summary.name}
        originalFilename={summary.original_filename}
        history={history}
        onClose={() => setCodeExportOpen(false)}
      />
    </div>
  );
}

export default function DatasetPage() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto max-w-[1440px] px-4 py-10 sm:px-6">
          <div className="h-12 w-64 rounded-card bg-bg-surface animate-pulse" />
        </div>
      }
    >
      <WorkbenchInner />
    </Suspense>
  );
}

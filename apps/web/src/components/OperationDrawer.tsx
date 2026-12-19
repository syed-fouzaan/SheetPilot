"use client";

import React, { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  BookmarkPlus,
  Check,
  Eye,
  Play,
  ShieldAlert,
  X,
} from "lucide-react";
import {
  OPERATION_REGISTRY,
  commitApprovedLocalPlan,
  previewLocalPlan,
  saveLocalWorkflow,
  type StagedLocalPreview,
} from "@/lib/local-engine";
import type { LocalVersionRecord } from "@/lib/local-db";
import type { OperationCall, OperationSpec } from "@/lib/types";

interface Props {
  open: boolean;
  datasetId: string;
  version: LocalVersionRecord;
  initialOperation?: string;
  initialParams?: Record<string, unknown>;
  onClose: () => void;
  onCommitted: (message: string) => void;
  channel?: "ui" | "ai-confirmed";
}

function defaultParamsFor(spec: OperationSpec, columns: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const props = (spec.params_schema as { properties?: Record<string, { default?: unknown; type?: string }> }).properties ?? {};
  for (const [k, schema] of Object.entries(props)) {
    if (schema.default !== undefined) out[k] = schema.default;
    else if (k === "columns") out[k] = columns.slice(0, 1);
    else if (k === "column") out[k] = columns[0] ?? "";
    else if (k === "order") out[k] = [...columns];
    else if (k === "mapping") out[k] = {};
    else if (k === "conditions") out[k] = [{ column: columns[0] ?? "", operator: "is_not_null", value: "" }];
    else if (k === "keys") out[k] = [{ column: columns[0] ?? "", direction: "asc", nulls: "last" }];
    else if (k === "output_columns") out[k] = ["part_1", "part_2"];
  }
  return out;
}

export function OperationDrawer({
  open,
  datasetId,
  version,
  initialOperation,
  initialParams,
  onClose,
  onCommitted,
  channel = "ui",
}: Props) {
  const [opName, setOpName] = useState(initialOperation || "remove_duplicates");
  const [params, setParams] = useState<Record<string, unknown>>({});
  const [staged, setStaged] = useState<StagedLocalPreview | null>(null);
  const [approved, setApproved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mappingText, setMappingText] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);
  const [previewMode, setPreviewMode] = useState<"diff" | "table">("diff");

  const spec = useMemo(
    () => OPERATION_REGISTRY.find((s) => s.name === opName) ?? OPERATION_REGISTRY[0],
    [opName],
  );

  useEffect(() => {
    if (!open) return;
    const chosenName = initialOperation || "remove_duplicates";
    setOpName(chosenName);
    const chosenSpec = OPERATION_REGISTRY.find((s) => s.name === chosenName) ?? OPERATION_REGISTRY[0];
    const nextParams = initialParams
      ? { ...defaultParamsFor(chosenSpec, version.columns), ...initialParams }
      : defaultParamsFor(chosenSpec, version.columns);
    setParams(nextParams);
    if (nextParams.mapping && typeof nextParams.mapping === "object") {
      setMappingText(
        Object.entries(nextParams.mapping as Record<string, string>)
          .map(([k, v]) => `${k} => ${v}`)
          .join("\n"),
      );
    } else {
      setMappingText("");
    }
    setStaged(null);
    setApproved(false);
    setError(null);
    setSavedNotice(false);
  }, [open, initialOperation, initialParams, version.columns]);

  if (!open) return null;

  const isDestructive =
    spec.destructive ||
    (spec.destructive_when
      ? Object.entries(spec.destructive_when).every(([k, v]) => params[k] === v)
      : false);

  const handleOpChange = (nextName: string) => {
    setOpName(nextName);
    const nextSpec = OPERATION_REGISTRY.find((s) => s.name === nextName) ?? OPERATION_REGISTRY[0];
    setParams(defaultParamsFor(nextSpec, version.columns));
    setMappingText("");
    setStaged(null);
    setApproved(false);
    setError(null);
  };

  const buildCall = (): OperationCall => {
    const cleanParams = { ...params };
    if (spec.name === "rename_columns" || spec.name === "normalize_categories") {
      const map: Record<string, string> = {};
      mappingText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .forEach((line) => {
          const [k, ...rest] = line.split("=>");
          if (k && rest.length) map[k.trim()] = rest.join("=>").trim();
        });
      cleanParams.mapping = map;
    }
    if (spec.name === "split_column" && typeof cleanParams.output_columns === "string") {
      cleanParams.output_columns = cleanParams.output_columns
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return { operation: spec.name, params: cleanParams };
  };

  const handlePreview = async () => {
    setError(null);
    setBusy(true);
    setApproved(false);
    try {
      const call = buildCall();
      const result = await previewLocalPlan(datasetId, version, [call]);
      setStaged(result);
    } catch (e) {
      setStaged(null);
      setError(e instanceof Error ? e.message : "Preview failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleCommit = async () => {
    if (!staged) return;
    if (isDestructive && !approved) {
      setError("Please confirm the approval checkbox for this destructive operation.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const call = buildCall();
      const newVer = await commitApprovedLocalPlan(datasetId, version.id, [call], staged, channel);
      onCommitted(`Applied "${spec.title}" as v${newVer.version_no} (${staged.summary.rows_affected} row(s) affected).`);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Commit failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAsWorkflow = async () => {
    try {
      const call = buildCall();
      const cols = Array.isArray(call.params.columns)
        ? (call.params.columns as string[])
        : typeof call.params.column === "string"
        ? [call.params.column]
        : [];
      await saveLocalWorkflow(`${spec.title} recipe`, spec.description, [call], cols);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2500);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save workflow.");
    }
  };

  const toggleColumnInArray = (fieldName: string, col: string) => {
    const curr = Array.isArray(params[fieldName]) ? ([...(params[fieldName] as string[])]) : [];
    const next = curr.includes(col) ? curr.filter((c) => c !== col) : [...curr, col];
    setParams((p) => ({ ...p, [fieldName]: next }));
    setStaged(null);
  };

  const toggleStringInArray = (fieldName: string, val: string) => {
    const curr = Array.isArray(params[fieldName]) ? ([...(params[fieldName] as string[])]) : [];
    const next = curr.includes(val) ? curr.filter((c) => c !== val) : [...curr, val];
    setParams((p) => ({ ...p, [fieldName]: next }));
    setStaged(null);
  };

  const cleaningOps = OPERATION_REGISTRY.filter((o) => o.category === "cleaning");
  const transformOps = OPERATION_REGISTRY.filter((o) => o.category === "transform");

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-label="Transform dataset"
    >
      <div className="contain-scroll flex h-full w-full max-w-[540px] flex-col border-l border-border bg-bg-surface shadow-elevated">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-[16px] font-semibold text-text-primary">Operation Drawer</h2>
            <p className="text-[12px] text-text-muted mt-0.5">
              Preview before applying · Bound to <span className="font-mono">v{version.version_no}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close drawer"
            className="rounded-control p-1.5 text-text-muted hover:bg-bg-subtle hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="contain-scroll flex-1 overflow-y-auto px-5 py-4 space-y-5">
          {/* Operation Picker */}
          <div>
            <label className="block text-[12px] font-medium text-text-secondary mb-1.5">
              Operation
            </label>
            <select
              value={opName}
              onChange={(e) => handleOpChange(e.target.value)}
              className="w-full rounded-control border border-border bg-bg-page px-3 py-2 text-base sm:text-[13px] font-medium text-text-primary"
            >
              <optgroup label="Cleaning Operations">
                {cleaningOps.map((o) => (
                  <option key={o.name} value={o.name}>
                    {o.title} {o.destructive ? "(destructive)" : ""}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Transform & Reshape">
                {transformOps.map((o) => (
                  <option key={o.name} value={o.name}>
                    {o.title} {o.destructive ? "(destructive)" : ""}
                  </option>
                ))}
              </optgroup>
            </select>
            <p className="mt-2 text-[12px] text-text-secondary leading-relaxed">{spec.description}</p>
            {isDestructive && (
              <div className="mt-2.5 inline-flex items-center gap-1.5 rounded-full bg-status-dangerSoft px-2.5 py-0.5 text-[11px] font-medium text-status-danger">
                <ShieldAlert className="h-3.5 w-3.5" />
                Destructive — requires approval (undo preserves original)
              </div>
            )}
          </div>

          {/* Dynamic Spec-driven Fields */}
          <div className="space-y-4 rounded-card border border-border bg-bg-page p-4">
            {spec.ui_hints.fields.map((field) => {
              if (
                field.show_when &&
                !Object.entries(field.show_when).every(([k, v]) => params[k] === v)
              ) {
                return null;
              }
              return (
                <div key={field.name}>
                  <label className="block text-[12px] font-medium text-text-secondary mb-1.5">
                    {field.label}
                  </label>

                  {field.widget === "multi_column" && (
                    <div className="flex flex-wrap gap-1.5">
                      {version.columns.map((col) => {
                        const active = Array.isArray(params[field.name]) && (params[field.name] as string[]).includes(col);
                        return (
                          <button
                            key={col}
                            type="button"
                            onClick={() => toggleColumnInArray(field.name, col)}
                            className={`rounded-control border px-2.5 py-1 text-[12px] font-mono transition-colors ${
                              active
                                ? "border-accent bg-accent-soft text-accent-text font-medium"
                                : "border-border bg-bg-surface text-text-secondary hover:bg-bg-subtle"
                            }`}
                          >
                            {col}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {field.widget === "column" && (
                    <select
                      value={String(params[field.name] ?? "")}
                      onChange={(e) => {
                        setParams((p) => ({ ...p, [field.name]: e.target.value }));
                        setStaged(null);
                      }}
                      className="w-full rounded-control border border-border bg-bg-surface px-3 py-2 text-base sm:text-[13px] font-mono text-text-primary"
                    >
                      {version.columns.map((col) => (
                        <option key={col} value={col}>
                          {col}
                        </option>
                      ))}
                    </select>
                  )}

                  {field.widget === "select" && (
                    <select
                      value={String(params[field.name] ?? "")}
                      onChange={(e) => {
                        setParams((p) => ({ ...p, [field.name]: e.target.value }));
                        setStaged(null);
                      }}
                      className="w-full rounded-control border border-border bg-bg-surface px-3 py-2 text-base sm:text-[13px] text-text-primary"
                    >
                      {(field.options ?? []).map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  )}

                  {field.widget === "multi_select" && (
                    <div className="flex flex-wrap gap-1.5">
                      {(field.options ?? []).map((opt) => {
                        const active = Array.isArray(params[field.name]) && (params[field.name] as string[]).includes(opt.value);
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => toggleStringInArray(field.name, opt.value)}
                            className={`rounded-control border px-2.5 py-1 text-[12px] transition-colors ${
                              active
                                ? "border-accent bg-accent-soft text-accent-text font-medium"
                                : "border-border bg-bg-surface text-text-secondary hover:bg-bg-subtle"
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {field.widget === "checkbox" && (
                    <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-text-primary">
                      <input
                        type="checkbox"
                        checked={Boolean(params[field.name])}
                        onChange={(e) => {
                          setParams((p) => ({ ...p, [field.name]: e.target.checked }));
                          setStaged(null);
                        }}
                        className="h-4 w-4 rounded border-border accent-[#0f766e]"
                      />
                      <span>Enabled</span>
                    </label>
                  )}

                  {(field.widget === "text" || field.widget === "string_list") && (
                    <input
                      type="text"
                      value={
                        Array.isArray(params[field.name])
                          ? (params[field.name] as string[]).join(", ")
                          : String(params[field.name] ?? "")
                      }
                      onChange={(e) => {
                        setParams((p) => ({ ...p, [field.name]: e.target.value }));
                        setStaged(null);
                      }}
                      className="w-full rounded-control border border-border bg-bg-surface px-3 py-2 text-base sm:text-[13px] text-text-primary font-mono"
                    />
                  )}

                  {field.widget === "number" && (
                    <input
                      type="number"
                      step="any"
                      value={params[field.name] === null || params[field.name] === undefined ? "" : String(params[field.name])}
                      onChange={(e) => {
                        setParams((p) => ({
                          ...p,
                          [field.name]: e.target.value === "" ? null : Number(e.target.value),
                        }));
                        setStaged(null);
                      }}
                      className="w-full rounded-control border border-border bg-bg-surface px-3 py-2 text-base sm:text-[13px] tabular-nums text-text-primary"
                    />
                  )}

                  {(field.widget === "column_mapping" || field.widget === "value_mapping") && (
                    <div>
                      <textarea
                        rows={4}
                        value={mappingText}
                        onChange={(e) => {
                          setMappingText(e.target.value);
                          setStaged(null);
                        }}
                        placeholder={
                          field.widget === "column_mapping"
                            ? "old_column => new_column"
                            : "m => Male\nmale => Male"
                        }
                        className="w-full rounded-control border border-border bg-bg-surface px-3 py-2 text-base sm:text-[12px] font-mono text-text-primary"
                      />
                      <p className="mt-1 text-[11px] text-text-muted">One mapping per line: <code className="font-mono">source =&gt; target</code></p>
                    </div>
                  )}

                  {field.widget === "filter_builder" && (
                    <div className="space-y-2">
                      {((params.conditions as { column: string; operator: string; value?: string }[]) ?? []).map((cond, idx) => (
                        <div key={idx} className="grid grid-cols-3 gap-1.5">
                          <select
                            value={cond.column}
                            onChange={(e) => {
                              const next = [...((params.conditions as { column: string; operator: string; value?: string }[]) ?? [])];
                              next[idx] = { ...next[idx], column: e.target.value };
                              setParams((p) => ({ ...p, conditions: next }));
                              setStaged(null);
                            }}
                            className="rounded border border-border bg-bg-surface px-2 py-1.5 text-[12px] font-mono"
                          >
                            {version.columns.map((c) => <option key={c} value={c}>{c}</option>)}
                          </select>
                          <select
                            value={cond.operator}
                            onChange={(e) => {
                              const next = [...((params.conditions as { column: string; operator: string; value?: string }[]) ?? [])];
                              next[idx] = { ...next[idx], operator: e.target.value };
                              setParams((p) => ({ ...p, conditions: next }));
                              setStaged(null);
                            }}
                            className="rounded border border-border bg-bg-surface px-2 py-1.5 text-[12px]"
                          >
                            {["eq", "neq", "contains", "not_contains", "gt", "gte", "lt", "lte", "starts_with", "ends_with", "is_null", "is_not_null"].map((op) => (
                              <option key={op} value={op}>{op}</option>
                            ))}
                          </select>
                          <input
                            type="text"
                            placeholder="value"
                            value={String(cond.value ?? "")}
                            disabled={cond.operator === "is_null" || cond.operator === "is_not_null"}
                            onChange={(e) => {
                              const next = [...((params.conditions as { column: string; operator: string; value?: string }[]) ?? [])];
                              next[idx] = { ...next[idx], value: e.target.value };
                              setParams((p) => ({ ...p, conditions: next }));
                              setStaged(null);
                            }}
                            className="rounded border border-border bg-bg-surface px-2 py-1.5 text-[12px]"
                          />
                        </div>
                      ))}
                      <button
                        type="button"
                        onClick={() => {
                          const curr = (params.conditions as { column: string; operator: string; value?: string }[]) ?? [];
                          setParams((p) => ({
                            ...p,
                            conditions: [...curr, { column: version.columns[0] ?? "", operator: "eq", value: "" }],
                          }));
                          setStaged(null);
                        }}
                        className="text-[12px] font-medium text-accent-text hover:underline"
                      >
                        + Add condition
                      </button>
                    </div>
                  )}

                  {field.widget === "sort_builder" && (
                    <div className="space-y-2">
                      {((params.keys as { column: string; direction: string; nulls: string }[]) ?? []).map((k, idx) => (
                        <div key={idx} className="grid grid-cols-3 gap-1.5">
                          <select
                            value={k.column}
                            onChange={(e) => {
                              const next = [...((params.keys as { column: string; direction: string; nulls: string }[]) ?? [])];
                              next[idx] = { ...next[idx], column: e.target.value };
                              setParams((p) => ({ ...p, keys: next }));
                              setStaged(null);
                            }}
                            className="rounded border border-border bg-bg-surface px-2 py-1.5 text-[12px] font-mono"
                          >
                            {version.columns.map((c) => <option key={c} value={c}>{c}</option>)}
                          </select>
                          <select
                            value={k.direction}
                            onChange={(e) => {
                              const next = [...((params.keys as { column: string; direction: string; nulls: string }[]) ?? [])];
                              next[idx] = { ...next[idx], direction: e.target.value };
                              setParams((p) => ({ ...p, keys: next }));
                              setStaged(null);
                            }}
                            className="rounded border border-border bg-bg-surface px-2 py-1.5 text-[12px]"
                          >
                            <option value="asc">Ascending</option>
                            <option value="desc">Descending</option>
                          </select>
                          <select
                            value={k.nulls ?? "last"}
                            onChange={(e) => {
                              const next = [...((params.keys as { column: string; direction: string; nulls: string }[]) ?? [])];
                              next[idx] = { ...next[idx], nulls: e.target.value };
                              setParams((p) => ({ ...p, keys: next }));
                              setStaged(null);
                            }}
                            className="rounded border border-border bg-bg-surface px-2 py-1.5 text-[12px]"
                          >
                            <option value="last">Nulls last</option>
                            <option value="first">Nulls first</option>
                          </select>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {error && (
            <div className="flex items-start gap-2 rounded-card border border-status-danger/30 bg-status-dangerSoft px-3.5 py-2.5 text-[12px] text-status-danger">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* Staged Preview Result */}
          {staged && (
            <div className="space-y-3 rounded-card border border-accent/40 bg-accent-soft/30 p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[13px] font-semibold text-text-primary flex items-center gap-1.5">
                  <Eye className="h-4 w-4 text-accent-text" />
                  Staged preview ready
                </h3>
                <span className="font-mono text-[10px] text-text-muted">
                  hash:{staged.plan_hash.slice(0, 10)}
                </span>
              </div>

              <div className="grid grid-cols-3 gap-2 rounded-control bg-bg-surface border border-border p-2.5 text-center tabular-nums">
                <div>
                  <span className="block text-[11px] text-text-muted">Rows</span>
                  <span className="text-[13px] font-semibold text-text-primary">
                    {staged.summary.rows_before} → {staged.summary.rows_after}
                  </span>
                </div>
                <div>
                  <span className="block text-[11px] text-text-muted">Affected</span>
                  <span className="text-[13px] font-semibold text-accent-text">
                    {staged.summary.rows_affected}
                  </span>
                </div>
                <div>
                  <span className="block text-[11px] text-text-muted">Columns</span>
                  <span className="text-[13px] font-semibold text-text-primary">
                    {staged.summary.cols_before} → {staged.summary.cols_after}
                  </span>
                </div>
              </div>

              {staged.summary.warnings.map((w, i) => (
                <p key={i} className="rounded-control bg-status-warnSoft px-3 py-2 text-[12px] text-status-warn">
                  {w}
                </p>
              ))}

              {staged.summary.columns_added.length > 0 && (
                <p className="text-[12px] text-status-success">
                  + Added columns: <span className="font-mono">{staged.summary.columns_added.join(", ")}</span>
                </p>
              )}

              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-text-muted">Preview view</span>
                <div className="inline-flex rounded-control bg-bg-surface border border-border p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setPreviewMode("diff")}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      previewMode === "diff" ? "bg-accent-soft text-accent-text" : "text-text-secondary"
                    }`}
                  >
                    Visual Diff
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewMode("table")}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      previewMode === "table" ? "bg-accent-soft text-accent-text" : "text-text-secondary"
                    }`}
                  >
                    Output Table
                  </button>
                </div>
              </div>

              {previewMode === "diff" ? (
                <div className="overflow-x-auto rounded-control border border-border bg-bg-surface">
                  <table className="w-full text-left text-[11px] border-collapse">
                    <thead className="bg-bg-subtle">
                      <tr>
                        <th className="whitespace-nowrap border-b border-border px-2 py-1.5 font-mono font-medium text-text-muted w-12">Row</th>
                        {staged.columns.slice(0, 6).map((c) => {
                          const isAdded = staged.summary.columns_added.includes(c);
                          return (
                            <th
                              key={c}
                              className={`whitespace-nowrap border-b border-border px-2.5 py-1.5 font-mono font-medium ${
                                isAdded ? "bg-status-successSoft text-status-success" : "text-text-secondary"
                              }`}
                            >
                              {isAdded ? `+ ${c}` : c}
                            </th>
                          );
                        })}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle">
                      {(() => {
                        const afterById = new Map(staged.rows.map((r) => [r.__row_id, r]));
                        return version.rows.slice(0, 10).map((bRow) => {
                          const aRow = afterById.get(bRow.__row_id);
                          const removed = !aRow;
                          return (
                            <tr key={bRow.__row_id} className={removed ? "bg-status-dangerSoft/60" : ""}>
                              <td className="px-2 py-1 font-mono text-text-muted tabular-nums">
                                {removed ? `−${bRow.__row_id}` : bRow.__row_id}
                              </td>
                              {staged.columns.slice(0, 6).map((c) => {
                                const beforeVal = bRow[c];
                                const afterVal = aRow ? aRow[c] : beforeVal;
                                const isAddedCol = staged.summary.columns_added.includes(c);
                                const changed = !removed && !isAddedCol && String(beforeVal ?? "__N__") !== String(afterVal ?? "__N__");
                                if (removed) {
                                  return (
                                    <td key={c} className="whitespace-nowrap max-w-[140px] truncate px-2.5 py-1 font-mono text-status-danger line-through">
                                      {beforeVal === null || beforeVal === "" ? "null" : String(beforeVal)}
                                    </td>
                                  );
                                }
                                if (isAddedCol) {
                                  return (
                                    <td key={c} className="whitespace-nowrap max-w-[140px] truncate bg-status-successSoft/40 px-2.5 py-1 font-mono text-status-success">
                                      {afterVal === null || afterVal === "" ? "null" : String(afterVal)}
                                    </td>
                                  );
                                }
                                if (changed) {
                                  return (
                                    <td key={c} className="whitespace-nowrap max-w-[180px] truncate bg-status-warnSoft/60 px-2.5 py-1 font-mono">
                                      <span className="text-status-danger line-through mr-1">{beforeVal === null || beforeVal === "" ? "∅" : String(beforeVal)}</span>
                                      <span className="text-status-success font-medium">→ {afterVal === null || afterVal === "" ? "∅" : String(afterVal)}</span>
                                    </td>
                                  );
                                }
                                return (
                                  <td key={c} className="whitespace-nowrap max-w-[140px] truncate px-2.5 py-1 font-mono text-text-primary">
                                    {afterVal === null || afterVal === "" ? <span className="text-text-muted italic">null</span> : String(afterVal)}
                                  </td>
                                );
                              })}
                            </tr>
                          );
                        });
                      })()}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="overflow-x-auto rounded-control border border-border bg-bg-surface">
                  <table className="w-full text-left text-[11px] border-collapse">
                    <thead className="bg-bg-subtle">
                      <tr>
                        {staged.columns.slice(0, 6).map((c) => (
                          <th key={c} className="whitespace-nowrap border-b border-border px-2.5 py-1.5 font-mono font-medium text-text-secondary">
                            {c}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle">
                      {staged.summary.sample_after.slice(0, 6).map((r, i) => (
                        <tr key={i}>
                          {staged.columns.slice(0, 6).map((c) => (
                            <td key={c} className="whitespace-nowrap max-w-[140px] truncate px-2.5 py-1 font-mono text-text-primary">
                              {r[c] === null || r[c] === "" ? <span className="text-text-muted italic">null</span> : String(r[c])}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {isDestructive && (
                <label className="flex cursor-pointer items-start gap-2 rounded-control border border-status-danger/30 bg-bg-surface px-3 py-2.5 text-[12px] text-text-primary">
                  <input
                    type="checkbox"
                    checked={approved}
                    onChange={(e) => setApproved(e.target.checked)}
                    className="mt-0.5 h-4 w-4 accent-[#b91c1c]"
                  />
                  <span>
                    I reviewed the staged preview and approve creating a new version (original{" "}
                    <span className="font-mono">v{version.version_no}</span> stays preserved).
                  </span>
                </label>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 border-t border-border bg-bg-subtle/40 px-5 py-3.5">
          <button
            type="button"
            onClick={handleSaveAsWorkflow}
            className="inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-surface px-3 py-2 text-[12px] font-medium text-text-secondary hover:bg-bg-subtle"
          >
            {savedNotice ? <Check className="h-3.5 w-3.5 text-status-success" /> : <BookmarkPlus className="h-3.5 w-3.5" />}
            {savedNotice ? "Saved recipe" : "Save workflow"}
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={handlePreview}
              className="inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-surface px-3.5 py-2 text-[13px] font-medium text-text-primary hover:bg-bg-subtle disabled:opacity-60"
            >
              <Eye className="h-3.5 w-3.5" />
              Preview
            </button>
            <button
              type="button"
              disabled={busy || !staged || (isDestructive && !approved)}
              onClick={handleCommit}
              className="inline-flex items-center gap-1.5 rounded-control bg-accent px-4 py-2 text-[13px] font-medium text-text-inverse hover:bg-accent-hover disabled:opacity-45 transition-colors"
            >
              <Play className="h-3.5 w-3.5" />
              Apply to new version
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

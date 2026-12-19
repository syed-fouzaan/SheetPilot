"use client";

import React, { useState } from "react";
import { Check, Copy, Plug, ShieldAlert, Terminal } from "lucide-react";
import { OPERATION_REGISTRY } from "@/lib/local-engine";

const MCP_CONFIG = `{
  "mcpServers": {
    "sheetpilot": {
      "command": "python",
      "args": ["-m", "services.mcp.server"],
      "cwd": "/path/to/sheetpilot",
      "env": {
        "MCP_WORKSPACE_DIR": "/path/to/your/datasets"
      }
    }
  }
}`;

const MCP_TOOLS = [
  { name: "list_datasets", scope: "read", note: "List registered datasets in MCP_WORKSPACE_DIR" },
  { name: "profile_dataset", scope: "read", note: "Deterministic column profile stats" },
  { name: "get_data_quality_report", scope: "read", note: "Findings with row references" },
  { name: "find_duplicates", scope: "read", note: "Duplicate count preview by key columns" },
  { name: "preview_transformation", scope: "read", note: "Returns plan_token bound to dataset version" },
  { name: "analyze_dataset_tool", scope: "read", note: "Allow-listed group_by, histogram, correlation, box_plot" },
  { name: "compare_datasets_tool", scope: "read", note: "Added, removed, and changed rows diff" },
  { name: "apply_transformation", scope: "write", note: "Requires valid plan_token + idempotency_key" },
  { name: "get_operation_history", scope: "read", note: "Audit trail of committed operations" },
  { name: "export_dataset", scope: "write", note: "Writes formula-safe CSV/XLSX/JSON to workspace/exports" },
];

export default function DocsPage() {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(MCP_CONFIG);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="mx-auto max-w-[1100px] px-4 py-8 sm:px-6 space-y-8">
      <div>
        <h1 className="text-[26px] font-semibold tracking-[-0.02em] text-text-primary">
          Documentation, Operation Spec & MCP Setup
        </h1>
        <p className="mt-1 text-[14px] text-text-secondary">
          One declarative engine powering the Web UI, optional Gemini AI planner, FastAPI backend, and MCP clients.
        </p>
      </div>

      {/* MCP Setup */}
      <section className="rounded-card border border-border bg-bg-surface p-6 shadow-surface space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Plug className="h-5 w-5 text-accent-text" />
            <h2 className="text-[17px] font-semibold text-text-primary">Local MCP Server (stdio)</h2>
          </div>
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-page px-3 py-1.5 text-[12px] font-medium text-text-primary hover:bg-bg-subtle"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-status-success" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? "Copied" : "Copy config"}
          </button>
        </div>
        <p className="text-[13px] text-text-secondary">
          Browser-local datasets are never reachable from external AI clients. To let Claude Desktop, Cursor, or another MCP client inspect and transform local files safely, run SheetPilot&apos;s official Python MCP server against a dedicated folder:
        </p>
        <pre className="overflow-x-auto rounded-card border border-border bg-bg-page p-4 font-mono text-[12px] text-text-primary">
          {MCP_CONFIG}
        </pre>

        <div className="overflow-x-auto rounded-card border border-border">
          <table className="w-full text-left text-[12px] border-collapse">
            <thead className="bg-bg-subtle">
              <tr>
                <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Tool</th>
                <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Scope</th>
                <th className="border-b border-border px-3 py-2 font-medium text-text-secondary">Description</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {MCP_TOOLS.map((t) => (
                <tr key={t.name}>
                  <td className="px-3 py-2 font-mono font-semibold text-text-primary">{t.name}</td>
                  <td className="px-3 py-2">
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                        t.scope === "write"
                          ? "bg-status-warnSoft text-status-warn"
                          : "bg-status-infoSoft text-status-info"
                      }`}
                    >
                      {t.scope}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-text-secondary">{t.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Operation Spec Catalog */}
      <section className="space-y-3">
        <div className="flex items-center gap-2">
          <Terminal className="h-5 w-5 text-accent-text" />
          <h2 className="text-[17px] font-semibold text-text-primary">
            Canonical Operation Spec Catalog ({OPERATION_REGISTRY.length} operations)
          </h2>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          {OPERATION_REGISTRY.map((spec) => (
            <div key={spec.name} className="rounded-card border border-border bg-bg-surface p-4 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[13px] font-semibold text-text-primary">{spec.name}</span>
                <div className="flex items-center gap-1.5">
                  <span className="rounded bg-bg-subtle px-1.5 py-0.5 text-[10px] font-medium text-text-muted">
                    {spec.release}
                  </span>
                  {spec.destructive && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-status-dangerSoft px-1.5 py-0.5 text-[10px] font-medium text-status-danger">
                      <ShieldAlert className="h-3 w-3" />
                      destructive
                    </span>
                  )}
                </div>
              </div>
              <p className="text-[12px] text-text-secondary">{spec.description}</p>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

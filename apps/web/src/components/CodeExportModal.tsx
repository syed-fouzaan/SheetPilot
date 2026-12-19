"use client";

import React, { useMemo, useState } from "react";
import { Check, Code2, Copy, Download, X } from "lucide-react";
import {
  extractOperationPipeline,
  generateDuckDBSqlScript,
  generatePythonPipelineScript,
} from "@/lib/code-export";
import { triggerDownload } from "@/lib/local-engine";
import type { OperationRecordMeta } from "@/lib/types";

export function CodeExportModal({
  open,
  datasetName,
  originalFilename,
  history,
  onClose,
}: {
  open: boolean;
  datasetName: string;
  originalFilename: string;
  history: OperationRecordMeta[];
  onClose: () => void;
}) {
  const [lang, setLang] = useState<"sql" | "python">("sql");
  const [copied, setCopied] = useState(false);

  const ops = useMemo(() => extractOperationPipeline(history), [history]);
  const code = useMemo(
    () =>
      lang === "sql"
        ? generateDuckDBSqlScript(datasetName, originalFilename, ops)
        : generatePythonPipelineScript(datasetName, originalFilename, ops),
    [lang, datasetName, originalFilename, ops],
  );

  if (!open) return null;

  const base = datasetName.replace(/[^A-Za-z0-9_-]+/g, "_") || "sheetpilot";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="Export reproducible pipeline code"
    >
      <div className="contain-scroll flex max-h-[88dvh] w-full max-w-3xl flex-col overflow-hidden rounded-panel border border-border bg-bg-surface shadow-elevated">
        <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div className="flex items-center gap-2">
            <Code2 className="h-4 w-4 text-accent-text" />
            <div>
              <h2 className="text-[16px] font-semibold text-text-primary">Export Reproducible Pipeline</h2>
              <p className="text-[12px] text-text-muted">
                Generated deterministically from {ops.length} committed transformation(s) on {datasetName}
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close modal" className="rounded-control p-1.5 text-text-muted hover:bg-bg-subtle">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center justify-between gap-3 border-b border-border-subtle bg-bg-page px-5 py-2.5">
          <div className="inline-flex rounded-control bg-bg-subtle p-1">
            <button
              type="button"
              onClick={() => setLang("sql")}
              className={`rounded-[6px] px-3 py-1 text-[12px] font-medium transition-colors ${
                lang === "sql" ? "bg-bg-surface text-text-primary shadow-sm" : "text-text-secondary"
              }`}
            >
              DuckDB SQL (.sql)
            </button>
            <button
              type="button"
              onClick={() => setLang("python")}
              className={`rounded-[6px] px-3 py-1 text-[12px] font-medium transition-colors ${
                lang === "python" ? "bg-bg-surface text-text-primary shadow-sm" : "text-text-secondary"
              }`}
            >
              Python Script (.py)
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                navigator.clipboard.writeText(code);
                setCopied(true);
                setTimeout(() => setCopied(false), 2000);
              }}
              className="inline-flex items-center gap-1.5 rounded-control border border-border bg-bg-surface px-3 py-1.5 text-[12px] font-medium text-text-primary hover:bg-bg-subtle"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-status-success" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? "Copied!" : "Copy code"}
            </button>
            <button
              type="button"
              onClick={() =>
                triggerDownload(
                  code,
                  `${base}_pipeline.${lang === "sql" ? "sql" : "py"}`,
                  "text/plain;charset=utf-8",
                )
              }
              className="inline-flex items-center gap-1.5 rounded-control bg-accent px-3 py-1.5 text-[12px] font-medium text-text-inverse hover:bg-accent-hover"
            >
              <Download className="h-3.5 w-3.5" />
              Download
            </button>
          </div>
        </div>

        <pre className="contain-scroll flex-1 overflow-auto bg-bg-page p-5 font-mono text-[12px] leading-relaxed text-text-primary">
          {code}
        </pre>
      </div>
    </div>
  );
}

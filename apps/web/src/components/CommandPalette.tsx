"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  ArrowRight,
  BookOpen,
  Code2,
  GitCompareArrows,
  Layers,
  Moon,
  Search,
  Settings,
  Sparkles,
  Sun,
  Wand2,
  Workflow,
} from "lucide-react";
import { OPERATION_REGISTRY } from "@/lib/local-engine";
import { useAppStore } from "@/lib/store";

interface CommandItem {
  id: string;
  group: string;
  title: string;
  subtitle: string;
  icon: React.ComponentType<{ className?: string }>;
  action: () => void;
}

export function CommandPalette() {
  const router = useRouter();
  const { theme, toggleTheme } = useAppStore();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((prev) => !prev);
      } else if (e.key === "Escape") {
        setOpen(false);
      }
    };
    const onCustomOpen = () => setOpen(true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("sp:open-palette", onCustomOpen);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("sp:open-palette", onCustomOpen);
    };
  }, []);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelected(0);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    const nav: CommandItem[] = [
      { id: "nav-home", group: "Navigate", title: "Workspace Hub", subtitle: "Upload or reopen local datasets", icon: Layers, action: () => router.push("/") },
      { id: "nav-compare", group: "Navigate", title: "Compare & Join Datasets", subtitle: "Side-by-side diffs and merges", icon: GitCompareArrows, action: () => router.push("/compare") },
      { id: "nav-workflows", group: "Navigate", title: "Saved Workflows", subtitle: "Replay cleaning recipes across files", icon: Workflow, action: () => router.push("/workflows") },
      { id: "nav-observability", group: "Navigate", title: "Observability, Evals & LLMOps", subtitle: "Costs, timings, eval suite & debug traces", icon: Activity, action: () => router.push("/observability") },
      { id: "nav-docs", group: "Navigate", title: "Docs, Spec & MCP Setup", subtitle: "18 operations & Claude/Cursor config", icon: BookOpen, action: () => router.push("/docs") },
      { id: "nav-settings", group: "Navigate", title: "Settings & Privacy", subtitle: "Render backend URL, auth & Gemini key", icon: Settings, action: () => router.push("/settings") },
      { id: "act-theme", group: "Actions", title: `Switch to ${theme === "light" ? "Dark" : "Light"} Theme`, subtitle: "Toggle interface appearance", icon: theme === "light" ? Moon : Sun, action: () => toggleTheme() },
      { id: "act-autoplan", group: "Dataset Actions", title: "Run Safe Auto-Plan", subtitle: "Bundle non-destructive fixes (zero AI)", icon: Sparkles, action: () => window.dispatchEvent(new CustomEvent("sp:open-autoplan")) },
      { id: "act-code", group: "Dataset Actions", title: "Export Pipeline as Python / DuckDB SQL", subtitle: "Copy standalone reproducible code", icon: Code2, action: () => window.dispatchEvent(new CustomEvent("sp:open-code-export")) },
    ];

    const ops: CommandItem[] = OPERATION_REGISTRY.map((spec) => ({
      id: `op-${spec.name}`,
      group: "Operations",
      title: spec.title,
      subtitle: spec.description,
      icon: Wand2,
      action: () => {
        window.dispatchEvent(new CustomEvent("sp:open-operation", { detail: { operation: spec.name } }));
      },
    }));

    const all = [...nav, ...ops];
    if (!query.trim()) return all;
    const q = query.trim().toLowerCase();
    return all.filter(
      (i) =>
        i.title.toLowerCase().includes(q) ||
        i.subtitle.toLowerCase().includes(q) ||
        i.group.toLowerCase().includes(q),
    );
  }, [query, router, theme, toggleTheme]);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  if (!open) return null;

  const handlePick = (item: CommandItem) => {
    setOpen(false);
    item.action();
  };

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center bg-black/50 px-4 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Command palette"
    >
      <div className="w-full max-w-xl overflow-hidden rounded-panel border border-border bg-bg-surface shadow-elevated">
        <div className="flex items-center gap-3 border-b border-border px-4 py-3">
          <Search className="h-4 w-4 text-text-muted shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelected((s) => Math.min(items.length - 1, s + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelected((s) => Math.max(0, s - 1));
              } else if (e.key === "Enter" && items[selected]) {
                e.preventDefault();
                handlePick(items[selected]);
              }
            }}
            placeholder="Jump to page, run an operation, export SQL/Python…"
            className="flex-1 bg-transparent text-base sm:text-[14px] text-text-primary placeholder:text-text-muted focus:outline-none"
          />
          <kbd className="rounded border border-border bg-bg-subtle px-1.5 py-0.5 font-mono text-[10px] text-text-muted">
            ESC
          </kbd>
        </div>

        <div className="contain-scroll max-h-[55dvh] overflow-y-auto p-2">
          {items.length === 0 ? (
            <p className="px-3 py-8 text-center text-[13px] text-text-muted">
              No matching commands for “{query}”.
            </p>
          ) : (
            items.map((item, idx) => {
              const Icon = item.icon;
              const active = idx === selected;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setSelected(idx)}
                  onClick={() => handlePick(item)}
                  className={`flex w-full items-center justify-between gap-3 rounded-control px-3 py-2 text-left transition-colors ${
                    active ? "bg-accent-soft text-accent-text" : "text-text-primary hover:bg-bg-subtle"
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <Icon className="h-4 w-4 shrink-0 opacity-80" />
                    <div className="min-w-0">
                      <span className="block truncate text-[13px] font-medium">{item.title}</span>
                      <span className="block truncate text-[11px] text-text-muted">{item.subtitle}</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="rounded bg-bg-page px-1.5 py-0.5 text-[10px] font-medium text-text-muted border border-border-subtle">
                      {item.group}
                    </span>
                    {active && <ArrowRight className="h-3.5 w-3.5" />}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

"use client";

import React, { useEffect } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Activity,
  BookOpen,
  Cloud,
  GitCompareArrows,
  Layers,
  Moon,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  Workflow,
} from "lucide-react";
import { useAppStore } from "@/lib/store";
import { CommandPalette } from "./CommandPalette";

export function BrandLogo() {
  return (
    <span className="inline-flex items-center gap-2.5 select-none">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] bg-accent text-text-inverse shadow-sm">
        <svg viewBox="0 0 24 24" className="h-4.5 w-4.5" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="18" height="16" rx="2.5" />
          <path d="M3 10h18" />
          <path d="M9 10v10" />
          <path d="m13 15 2 2 4-4" />
        </svg>
      </span>
      <span className="flex flex-col leading-none">
        <span className="text-[15px] font-semibold tracking-[-0.02em] text-text-primary">SheetPilot</span>
        <span className="text-[11px] font-medium text-text-muted mt-0.5">Deterministic Data</span>
      </span>
    </span>
  );
}

const NAV_ITEMS = [
  { href: "/", label: "Workspace", icon: Layers },
  { href: "/compare", label: "Compare", icon: GitCompareArrows },
  { href: "/workflows", label: "Workflows", icon: Workflow },
  { href: "/observability", label: "Observability", icon: Activity },
  { href: "/docs", label: "Docs & MCP", icon: BookOpen },
  { href: "/settings", label: "Settings", icon: Settings },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { theme, toggleTheme, processingMode, hydrate } = useAppStore();

  useEffect(() => {
    hydrate();
  }, [hydrate]);

  return (
    <div className="min-h-dvh flex flex-col bg-bg-page text-text-primary">
      <header className="sticky top-0 z-40 h-14 border-b border-border bg-bg-surface/90 backdrop-blur-md">
        <div className="mx-auto flex h-full max-w-[1440px] items-center justify-between gap-4 px-4 sm:px-6">
          <div className="flex items-center gap-6 min-w-0">
            <Link href="/" className="shrink-0 focus-visible:outline-none">
              <BrandLogo />
            </Link>
            <nav aria-label="Primary" className="hidden md:flex items-center gap-1">
              {NAV_ITEMS.map((item) => {
                const active =
                  item.href === "/"
                    ? pathname === "/" || pathname.startsWith("/dataset")
                    : pathname.startsWith(item.href);
                const Icon = item.icon;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    className={`inline-flex items-center gap-1.5 rounded-control px-3 py-1.5 text-[13px] font-medium transition-colors whitespace-nowrap ${
                      active
                        ? "bg-accent-soft text-accent-text"
                        : "text-text-secondary hover:bg-bg-subtle hover:text-text-primary"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
                    <span>{item.label}</span>
                  </Link>
                );
              })}
            </nav>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent("sp:open-palette"))}
              className="hidden sm:inline-flex items-center gap-2 rounded-control border border-border bg-bg-page px-2.5 py-1 text-[12px] text-text-muted hover:bg-bg-subtle hover:text-text-primary transition-colors"
              aria-label="Open command palette"
            >
              <Search className="h-3.5 w-3.5" />
              <span>Commands</span>
              <kbd className="rounded border border-border bg-bg-surface px-1 py-0.2 font-mono text-[10px]">
                ⌘K
              </kbd>
            </button>

            <Link
              href="/settings"
              title="Processing environment & privacy controls"
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] font-medium whitespace-nowrap transition-colors ${
                processingMode === "local"
                  ? "border-border bg-status-successSoft text-status-success"
                  : "border-border bg-status-infoSoft text-status-info"
              }`}
            >
              {processingMode === "local" ? (
                <>
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                  <span className="hidden sm:inline">On this device</span>
                  <span className="sm:hidden">Local</span>
                </>
              ) : (
                <>
                  <Cloud className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                  <span>Hosted API</span>
                </>
              )}
            </Link>

            <button
              type="button"
              onClick={toggleTheme}
              aria-label={`Switch to ${theme === "light" ? "dark" : "light"} theme`}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control border border-border bg-bg-surface text-text-secondary hover:bg-bg-subtle hover:text-text-primary transition-colors"
            >
              {theme === "light" ? (
                <Moon className="h-4 w-4" strokeWidth={1.8} />
              ) : (
                <Sun className="h-4 w-4" strokeWidth={1.8} />
              )}
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 min-w-0">{children}</main>
      <CommandPalette />
    </div>
  );
}

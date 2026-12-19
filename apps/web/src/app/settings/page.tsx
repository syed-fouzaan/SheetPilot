"use client";

import React, { useState } from "react";
import { CheckCircle2, Cloud, KeyRound, ShieldCheck, Sparkles } from "lucide-react";
import { apiHealthCheck, apiLogin, apiRegister } from "@/lib/remote-api";
import { useAppStore } from "@/lib/store";

export default function SettingsPage() {
  const {
    processingMode,
    setProcessingMode,
    apiUrl,
    setApiUrl,
    authToken,
    authUser,
    setAuth,
    geminiKey,
    setGeminiKey,
    geminiModel,
    setGeminiModel,
    telemetryOptIn,
    setTelemetryOptIn,
  } = useAppStore();

  const [healthStatus, setHealthStatus] = useState<string | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [authMsg, setAuthMsg] = useState<string | null>(null);
  const [authErr, setAuthErr] = useState<string | null>(null);

  const handleTestBackend = async () => {
    setHealthStatus(null);
    setHealthError(null);
    try {
      const res = await apiHealthCheck(apiUrl);
      setHealthStatus(`Connected · ${res.service} v${res.version} (max ${res.max_upload_mb} MB / ${res.max_rows.toLocaleString()} rows)`);
    } catch (e) {
      setHealthError(e instanceof Error ? e.message : "Could not reach backend.");
    }
  };

  const handleAuth = async (mode: "login" | "register") => {
    setAuthMsg(null);
    setAuthErr(null);
    try {
      const res =
        mode === "register"
          ? await apiRegister(apiUrl, email, password, displayName || "User")
          : await apiLogin(apiUrl, email, password);
      setAuth(res.access_token, res.user);
      setAuthMsg(`Signed in as ${res.user.email}`);
    } catch (e) {
      setAuthErr(e instanceof Error ? e.message : "Authentication failed.");
    }
  };

  return (
    <div className="mx-auto max-w-[820px] px-4 py-8 sm:px-6 space-y-6">
      <div>
        <h1 className="text-[26px] font-semibold tracking-[-0.02em] text-text-primary">
          Settings & Privacy Controls
        </h1>
        <p className="mt-1 text-[14px] text-text-secondary">
          Configure where datasets are processed, connect your optional Render backend, and manage your session-only Gemini key.
        </p>
      </div>

      {/* Processing mode */}
      <section className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-4">
        <h2 className="text-[15px] font-semibold text-text-primary">Processing mode</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => setProcessingMode("local")}
            className={`rounded-card border p-4 text-left transition-colors ${
              processingMode === "local"
                ? "border-accent bg-accent-soft/40"
                : "border-border bg-bg-page hover:bg-bg-subtle"
            }`}
          >
            <ShieldCheck className="h-5 w-5 text-status-success mb-2" />
            <strong className="block text-[14px] text-text-primary">Local Mode (default)</strong>
            <p className="mt-1 text-[12px] text-text-secondary">
              Files stay inside this browser (IndexedDB). Zero uploads, zero account required.
            </p>
          </button>

          <button
            type="button"
            onClick={() => setProcessingMode("hosted")}
            className={`rounded-card border p-4 text-left transition-colors ${
              processingMode === "hosted"
                ? "border-accent bg-accent-soft/40"
                : "border-border bg-bg-page hover:bg-bg-subtle"
            }`}
          >
            <Cloud className="h-5 w-5 text-status-info mb-2" />
            <strong className="block text-[14px] text-text-primary">Hosted Backend (Render / Docker)</strong>
            <p className="mt-1 text-[12px] text-text-secondary">
              Use FastAPI + DuckDB/Polars + PostgreSQL for larger files, Remote MCP, and team-safe retention.
            </p>
          </button>
        </div>
      </section>

      {/* Hosted Backend Connection */}
      <section className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-4">
        <h2 className="text-[15px] font-semibold text-text-primary">Backend API URL</h2>
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            type="url"
            value={apiUrl}
            onChange={(e) => setApiUrl(e.target.value)}
            placeholder="https://sheetpilot-api.onrender.com"
            className="flex-1 rounded-control border border-border bg-bg-page px-3 py-2 text-base sm:text-[13px] font-mono text-text-primary"
          />
          <button
            type="button"
            onClick={handleTestBackend}
            className="rounded-control border border-border bg-bg-page px-4 py-2 text-[13px] font-medium text-text-primary hover:bg-bg-subtle shrink-0"
          >
            Test connection
          </button>
        </div>
        {healthStatus && (
          <p className="inline-flex items-center gap-1.5 text-[12px] text-status-success">
            <CheckCircle2 className="h-4 w-4" />
            {healthStatus}
          </p>
        )}
        {healthError && <p className="text-[12px] text-status-danger">{healthError}</p>}

        {/* Auth */}
        <div className="border-t border-border-subtle pt-4 space-y-3">
          <h3 className="text-[13px] font-semibold text-text-primary">Hosted Account (Argon2id + JWT)</h3>
          {authToken && authUser ? (
            <div className="flex items-center justify-between rounded-control bg-bg-page border border-border px-3.5 py-2.5 text-[13px]">
              <span>Signed in as <strong>{authUser.email}</strong></span>
              <button
                type="button"
                onClick={() => setAuth(null, null)}
                className="text-[12px] font-medium text-status-danger hover:underline"
              >
                Sign out
              </button>
            </div>
          ) : (
            <div className="grid gap-2 sm:grid-cols-3">
              <input
                type="email"
                placeholder="Email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="rounded-control border border-border bg-bg-page px-3 py-2 text-base sm:text-[13px]"
              />
              <input
                type="password"
                placeholder="Password (8+ chars)"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="rounded-control border border-border bg-bg-page px-3 py-2 text-base sm:text-[13px]"
              />
              <input
                type="text"
                placeholder="Name (for signup)"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className="rounded-control border border-border bg-bg-page px-3 py-2 text-base sm:text-[13px]"
              />
              <div className="sm:col-span-3 flex gap-2">
                <button type="button" onClick={() => handleAuth("login")} className="rounded-control bg-accent px-4 py-1.5 text-[12px] font-medium text-text-inverse hover:bg-accent-hover">
                  Sign in
                </button>
                <button type="button" onClick={() => handleAuth("register")} className="rounded-control border border-border bg-bg-page px-4 py-1.5 text-[12px] font-medium text-text-primary hover:bg-bg-subtle">
                  Create account
                </button>
              </div>
              {authMsg && <p className="sm:col-span-3 text-[12px] text-status-success">{authMsg}</p>}
              {authErr && <p className="sm:col-span-3 text-[12px] text-status-danger">{authErr}</p>}
            </div>
          )}
        </div>
      </section>

      {/* Gemini Key */}
      <section className="rounded-card border border-border bg-bg-surface p-5 shadow-surface space-y-3">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-accent-text" />
          <h2 className="text-[15px] font-semibold text-text-primary">Optional Gemini AI Key (BYOK)</h2>
        </div>
        <p className="text-[12px] text-text-secondary">
          In Local Mode, your key is kept strictly <strong>in browser memory for this tab session only</strong> — never written to localStorage or sent to SheetPilot servers. Core cleaning, profiling, and export work without any key.
        </p>
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="sm:col-span-2 relative">
            <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
            <input
              type="password"
              value={geminiKey}
              onChange={(e) => setGeminiKey(e.target.value)}
              placeholder="AIza…"
              className="w-full rounded-control border border-border bg-bg-page py-2 pl-9 pr-3 text-base sm:text-[13px] font-mono"
            />
          </div>
          <select
            value={geminiModel}
            onChange={(e) => setGeminiModel(e.target.value)}
            className="rounded-control border border-border bg-bg-page px-3 py-2 text-[13px] font-mono"
          >
            <option value="gemini-2.5-flash">gemini-2.5-flash</option>
            <option value="gemini-2.5-pro">gemini-2.5-pro</option>
          </select>
        </div>
      </section>

      {/* Telemetry */}
      <section className="rounded-card border border-border bg-bg-surface p-5 shadow-surface flex items-center justify-between gap-4">
        <div>
          <h2 className="text-[14px] font-semibold text-text-primary">Content-free telemetry</h2>
          <p className="text-[12px] text-text-muted mt-0.5">Off by default. Never transmits filenames, column names, or cell values.</p>
        </div>
        <input
          type="checkbox"
          checked={telemetryOptIn}
          onChange={(e) => setTelemetryOptIn(e.target.checked)}
          className="h-4 w-4 accent-[#0f766e]"
        />
      </section>
    </div>
  );
}

# SheetPilot Architecture

SheetPilot follows a strict **single-engine, multi-interface** architecture defined in PRD v2.0 and TRD v1.0.

```
apps/web (Next.js 15 App Router, static export on Netlify)
  ├── Local Mode (default): IndexedDB (Dexie) + deterministic TS op engine + egress-guard
  └── Hosted Mode (HTTPS):  FastAPI REST API (/api/v1) on Render / Docker

services/
  ├── processing/   # Core application service layer (registry, safe SQL renderer, DuckDB engine,
  │                 # hardened ingestion, profiler, quality rules, formula-safe exporter)
  ├── api/          # Thin FastAPI HTTP adapter (Argon2id + JWT auth, RFC 9457 errors, BlobStore)
  ├── ai/           # Optional Gemini structured planner (levels 0–3, data fencing, validation)
  └── mcp/          # Official Python MCP SDK server (stdio local + Streamable HTTP)

packages/
  └── operations/registry.json   # Single source of truth for all 18 R1/R2 operations
```

## Key Guarantees
1. **Correctness over intelligence:** All transformations are pure deterministic functions with `__row_id` tie-breaking.
2. **Preview → Approve → Commit:** Canonical SHA-256 `plan_hash` binds what was previewed to what gets committed. Stale plans return `409 stale_plan`.
3. **Immutable version graph:** Every commit creates a new version linked by `parent_id`. Undo, redo, and branching never delete originals.
4. **Privacy over convenience:** `egress-guard.ts` blocks remote requests for local datasets.
5. **Security hardening:** Magic-byte sniffing, executable/macro rejection, zip-bomb ratio limits, `defusedxml`, formula-injection sanitization (`=`, `+`, `-`, `@`), owner-scoped 404 isolation, strict single-SELECT read-only query panel.

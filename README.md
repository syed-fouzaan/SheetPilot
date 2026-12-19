# SheetPilot

[![CI](https://github.com/syed-fouzaan/SheetPilot/actions/workflows/ci.yml/badge.svg)](https://github.com/syed-fouzaan/SheetPilot/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-0f766e.svg)](./LICENSE)
[![Live Demo](https://img.shields.io/badge/Live-sheetpilot--workspace.netlify.app-0f766e)](https://sheetpilot-workspace.netlify.app)

> **Your data. Clean, understood and ready to use.**

SheetPilot is a free, open-source, **local-first** deterministic data workspace. Upload **CSV, XLSX, or JSON** files, understand data-quality issues, preview reversible transformations bound by canonical SHA-256 plan hashes, compare/join datasets, analyze with interactive charts, and export formula-safe outputs — through a polished Web UI, an optional **Google Gemini** planner, or **MCP-compatible AI clients**.

---

## Key Features

- **100% Working Local Mode (Zero Account / Zero API Key):** Runs right in your browser with IndexedDB persistence (Dexie) so datasets, immutable version graphs, and operation histories survive page reloads.
- **18 Declarative Operations (`packages/operations/registry.json`):** Single spec drives Python DuckDB engine, browser TypeScript engine, UI forms, Gemini AI planner, and MCP tools:
  - *Cleaning:* `remove_duplicates`, `flag_duplicates`, `handle_missing`, `normalize_text`, `normalize_dates`, `validate_numeric`, `normalize_categories`, `flag_outliers`, `normalize_phone`, `validate_email`
  - *Transform:* `rename_columns`, `reorder_columns`, `remove_columns`, `filter_rows`, `sort_rows`, `change_type`, `split_column`, `combine_columns`
- **Hardened Ingestion & Quality Rules:** Magic-byte sniffing, executable/macro rejection, XLSX zip-bomb guard, nested JSON dot-path flattening, and 10 transparent data-quality rules (`MISSING`, `DUP_EXACT`, `DUP_KEY`, `TYPE_MIX`, `DATE_AMBIG`, `EMAIL_INVALID`, `PHONE_INVALID`, `CATEGORY_VARIANTS`, `OUTLIER`, `WHITESPACE`). Detection never auto-fixes data.
- **Preview → Approve → Commit & Visual Cell Diff:** Toggle between inline red/amber/green cell-level diff and output table inside the Operation Drawer.
- **Data Health Scorecard (`0–100`, Grade A–F):** Live weighted score across Completeness, Uniqueness, Validity, and Consistency + Lighthouse-style printable HTML/PDF scorecard export.
- **Deterministic Safe Auto-Plan (Zero AI):** One click bundles non-destructive fixes into a checkbox-controlled multi-step preview with live before → after health score delta.
- **`⌘K` / `Ctrl+K` Command Palette:** Jump to any page, run any of the 18 operations, trigger Auto-Plan, export SQL/Python, or toggle dark mode with keyboard shortcuts.
- **Column-Header Sparklines & Health Micro-Bars:** Instant frequency distribution bars and completeness strips directly inside every column header.
- **Interactive SVG Branching Version DAG:** Visual parent → child version tree with non-destructive undo/redo, checkout, and sibling branches.
- **Reproducible Code Export:** Export your dataset's exact committed history as standalone **DuckDB SQL (`.sql`)** or **Python (`.py`)** scripts.
- **AI Safety & Evaluation Suite (`tests/evaluation/`):** Automated CI benchmark testing tool-selection validity, fuzzy column suggestions, schema strictness, prompt-injection fencing, and disclosure levels 0–3.
- **Remote MCP Pending Approval Queue:** Backend endpoints (`/api/v1/mcp/pending-approvals`, `/api/v1/plans/{id}/reject`) so external AI clients never bypass human approval.
- **Compare & Join Datasets:** Side-by-side diffs with duplicate-key warnings, plus inner/left joins.
- **Analysis Studio & Read-Only Query Panel:** Bar, line, pie, histogram, scatter, and box-plot stats (Recharts), Pearson correlation, and guarded `SELECT`-only query panel.
- **Formula-Safe Exports:** CSV (optional UTF-8 BOM), XLSX, JSON, and printable HTML Quality Reports with `= + - @` formula-injection neutralization enabled by default.
- **Saved Workflows & Replay:** Export/import cleaning recipes as JSON with schema validation.
- **Optional Gemini AI Planner:** Disclosure levels 0–3, live payload inspector before sending, data fencing, validation, and zero auto-writes.
- **Official Python MCP Server:** Exposes 10 typed tools over `stdio` for Claude Desktop, Cursor, and MCP clients.

---

## Repository Structure

```text
sheetpilot/
├── apps/web/                 # Next.js 15 App Router (static export for Netlify)
├── packages/operations/      # Canonical Operation Spec Registry (registry.json)
├── services/
│   ├── processing/           # Core engine: registry, renderer, ingestion, profiler, exporter
│   ├── api/                  # FastAPI REST API (/api/v1), Auth (Argon2id + JWT), BlobStore
│   ├── ai/                   # Optional Google Gemini structured planner + guardrails
│   └── mcp/                  # Local MCP server (stdio) exposing 10 typed tools
├── workers/                  # RQ background worker entrypoint
├── tests/                    # Unit & integration pytest suites
├── sample-data/              # Redistributable messy CSV/JSON demo files
├── docker/Dockerfile.api     # Production API container
├── docker-compose.yml        # Full stack (Postgres + Redis + API + Worker)
├── render.yaml               # One-click Render Blueprint
├── netlify.toml              # Netlify static export config
└── docs/
    ├── ARCHITECTURE.md
    └── RENDER_DEPLOY_GUIDE.md
```

---

## Quick Start

### 1. Frontend (Local Mode — works immediately)
```bash
cd apps/web
npm install
npm run dev
# Open http://localhost:3000
```

### 2. Backend API (FastAPI + DuckDB/Polars)
```bash
uv venv .venv
uv pip install -e ".[dev]"
uvicorn services.api.main:app --reload --port 8000
# Health check: http://localhost:8000/healthz
# OpenAPI docs: http://localhost:8000/docs
```

### 3. Run Tests
```bash
.venv/Scripts/pytest -v   # Windows
# or: .venv/bin/pytest -v  # macOS / Linux
```

### 4. Local MCP Server
```bash
pip install -e ".[mcp]"
MCP_WORKSPACE_DIR=./sample-data python -m services.mcp.server
```

---

## Deployment

- **Frontend (Netlify):** Configured via [`netlify.toml`](./netlify.toml) (`base = "apps/web"`, `publish = "out"`).
- **Backend (Render):** Follow the complete step-by-step guide in [`docs/RENDER_DEPLOY_GUIDE.md`](./docs/RENDER_DEPLOY_GUIDE.md) or deploy directly with [`render.yaml`](./render.yaml).
- **Self-Hosted (Docker):** `docker compose up --build`.

---

## License

MIT — see [`LICENSE`](./LICENSE).

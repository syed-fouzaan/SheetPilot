# Step-by-Step Guide: Deploy SheetPilot Backend on Render

This guide deploys the **SheetPilot FastAPI backend** (`services/api`) with **PostgreSQL** on [Render](https://render.com) and connects it cleanly to your **Netlify frontend**.

---

## Option A — One-Click Blueprint Deploy (Recommended)

This repository already includes a ready-to-use [`render.yaml`](../render.yaml) Blueprint.

1. Sign in to [https://dashboard.render.com](https://dashboard.render.com).
2. Click **New +** → **Blueprint**.
3. Connect your GitHub account and select **`syed-fouzaan/SheetPilot`**.
4. Render automatically detects `render.yaml` and shows:
   - Web Service: **`sheetpilot-api`** (Python 3.12, FastAPI + Uvicorn + DuckDB + Polars + Gemini + MCP)
   - Managed PostgreSQL database: **`sheetpilot-db`** (free tier)
5. When prompted for **`GEMINI_API_KEY`**, paste your Google Gemini API key (optional — leave blank if you want users to bring their own key or run without AI).
6. Click **Apply**. Render builds and deploys your API in ~2–3 minutes.
7. Copy your new backend URL (for example: `https://sheetpilot-api.onrender.com`).

---

## Option B — Manual Setup on Render

### Step 1: Create PostgreSQL Database
1. In the Render dashboard, click **New +** → **PostgreSQL**.
2. Name: `sheetpilot-db` · Database: `sheetpilot` · User: `sheetpilot` · Plan: **Free** (or Starter for persistent backups).
3. Click **Create Database** and copy the **Internal Database URL**.

### Step 2: Create Web Service
1. Click **New +** → **Web Service**.
2. Connect repository **`syed-fouzaan/SheetPilot`** (branch: `main`).
3. Configure settings:
   | Field | Value |
   | --- | --- |
   | **Name** | `sheetpilot-api` |
   | **Runtime** | `Python 3` |
   | **Root Directory** | *(leave blank — repo root)* |
   | **Build Command** | `pip install --upgrade pip && pip install ".[postgres,ai,mcp]"` |
   | **Start Command** | `uvicorn services.api.main:app --host 0.0.0.0 --port $PORT` |
   | **Health Check Path** | `/healthz` |
   | **Instance Type** | Free (or Starter for zero cold starts) |

### Step 3: Add Environment Variables
Under **Environment** → **Add Environment Variable**, set:

| Key | Value | Required? |
| --- | --- | --- |
| `ENVIRONMENT` | `production` | Yes |
| `PYTHON_VERSION` | `3.12.7` | Yes |
| `SECRET_KEY` | Click **Generate** (random 48+ char string) | Yes |
| `KEK_SECRET` | Click **Generate** (encrypts user BYOK Gemini keys) | Yes |
| `DATABASE_URL` | Paste the **Internal Database URL** from Step 1 | Yes |
| `ALLOWED_ORIGINS` | `https://YOUR-SITE.netlify.app,http://localhost:3000` | Yes |
| `BLOB_BACKEND` | `local` *(or `s3` for Cloudflare R2 / AWS S3)* | Yes |
| `LOCAL_BLOB_DIR` | `/tmp/sheetpilot_blobs` *(use S3/R2 for persistent blobs)* | Yes |
| `MAX_UPLOAD_MB` | `25` | Recommended |
| `MAX_ROWS` | `100000` | Recommended |
| `AI_ENABLED` | `true` | Optional |
| `GEMINI_API_KEY` | Your Google AI Studio key | Optional |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Optional |

> **Important Note on `DATABASE_URL`:** Render sometimes provides URLs starting with `postgres://`. SheetPilot automatically normalizes them to `postgresql+psycopg://` for SQLAlchemy 2.

> **Important Note on Free-Tier Disk Persistence:** Render's free web service filesystem is ephemeral (`/tmp`). Metadata in PostgreSQL persists permanently, while uploaded Parquet blobs persist permanently if you configure an S3-compatible bucket (such as **Cloudflare R2** free tier — 10 GB free, zero egress fees):
> ```env
> BLOB_BACKEND=s3
> S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
> S3_BUCKET=sheetpilot-blobs
> S3_ACCESS_KEY=<your-r2-access-key>
> S3_SECRET_KEY=<your-r2-secret-key>
> S3_REGION=auto
> ```
> Then update the Render Build Command to `pip install --upgrade pip && pip install ".[prod]"`.

---

## Step 4: Verify Your Backend Is Live

Visit:
```
https://sheetpilot-api.onrender.com/healthz
```
Expected response:
```json
{
  "status": "ok",
  "service": "sheetpilot-api",
  "version": "1.0.0",
  "environment": "production",
  "ai_configured": false,
  "max_upload_mb": 25,
  "max_rows": 100000
}
```
Interactive OpenAPI docs are automatically live at:
```
https://sheetpilot-api.onrender.com/docs
```

---

## Step 5: Wire Netlify Frontend to Your Render Backend

1. Open your deployed SheetPilot Netlify site.
2. Go to **Settings** → **Backend API URL**.
3. Paste `https://sheetpilot-api.onrender.com` and click **Test connection**.
4. *(Optional default for all visitors)* In Netlify Dashboard → **Site configuration** → **Environment variables**, add:
   - `NEXT_PUBLIC_API_URL` = `https://sheetpilot-api.onrender.com`
   - Trigger a redeploy so the default API URL is baked in.
5. Make sure your Render `ALLOWED_ORIGINS` includes your exact Netlify URL **without a trailing slash** (e.g. `https://sheetpilot.netlify.app`), then save to redeploy Render.

---

## Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| First request takes ~30–50 s | Render Free tier spins down after 15 min idle. Upgrade to Starter ($7/mo) or ping `/healthz`. |
| Browser shows **CORS error** | Add exact Netlify origin (e.g. `https://your-site.netlify.app`, no trailing slash) to `ALLOWED_ORIGINS` on Render. |
| `401 Unauthorized` on API calls | Register/sign in under **Settings → Hosted Account** in the frontend. |
| Build fails on `psycopg` | Confirm Build Command includes `[postgres]` (or `[prod]`). |
| `502 Bad Gateway` | Confirm Start Command uses `--host 0.0.0.0 --port $PORT`. |

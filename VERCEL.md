# Deploying 9Router to Vercel

9Router stores everything (settings, provider connections, API keys, combos,
usage stats) in **one JSON document** — no SQLite, no native modules. On Vercel
that document is persisted through **Vercel Blob**, which survives redeploys:
ship a new version of the app and every change you made in the dashboard
remains exactly as you left it.

## Quick deploy

1. **Push this repo to your GitHub** (or fork it), then in
   [vercel.com](https://vercel.com) → **Add New → Project** → import the repo.
   Vercel auto-detects Next.js. No build settings needed.

2. **Create a Blob store and link it** (this is what makes your data survive
   updates):
   - In your Vercel project → **Storage** tab → **Create Database → Blob**.
   - After creation, click **Connect to Project** and pick your 9Router project.
     Vercel injects `BLOB_READ_WRITE_TOKEN` automatically.
   - Redeploy once after connecting (**Deployments → latest → Redeploy**) so
     the token is present at runtime.

   > Without the Blob store the app still runs — but data is written to the
   > ephemeral serverless filesystem and resets on every redeploy/cold start.

3. That's it. Open the deployment URL, log in with the default password
   `123456` and **change it immediately** in Dashboard → Profile.

## How persistence works

| Environment | Storage backend | Survives redeploy? |
| --- | --- | --- |
| Vercel (Blob connected) | one JSON file in Vercel Blob (`9router/db-data.json`) | Yes |
| Vercel (no Blob) | `/tmp` (per-instance) | No |
| Local / Docker / CLI | `~/.9router/db/data.json` (or `$DATA_DIR`) | Yes |

- The backend is chosen automatically: `BLOB_READ_WRITE_TOKEN` present → Blob,
  otherwise the local JSON file. Force it with `DB_JSON_BACKEND=disk|blob`.
- The JSON document is written atomically after every change (API key created,
  connection added, settings saved, usage tracked…).
- Warm serverless instances re-read the document periodically
  (`DB_JSON_SYNC_MS`, default 5000) so multiple instances see each other's
  writes.
- `BLOB_KEY` can override the blob pathname (`DB_BLOB_KEY`).

## Migrating from an existing (SQLite) installation

Run the app once with your old data folder mounted as `DATA_DIR`: on startup
the JSON store imports an existing `data.sqlite` (via sql.js WASM) and the old
`db.json` / `usage.json` / `disabledModels.json` / `request-details.json`
files automatically, then continues entirely on JSON. Nothing is deleted — the
legacy files stay where they are as a backup.

To bring local data **to** Vercel: Dashboard → Profile → *Download Backup*
gives you a JSON export; *Import Backup* on the Vercel deployment restores it
(export/import are storage-agnostic).

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `BLOB_READ_WRITE_TOKEN` | – (auto via Storage tab) | Enables the Blob backend |
| `DB_JSON_BACKEND` | auto | Force `disk` or `blob` |
| `DB_BLOB_KEY` | `9router/db-data.json` | Blob pathname |
| `DB_JSON_SYNC_MS` | `5000` | How often warm instances re-check the backend |
| `INITIAL_PASSWORD` | `123456` | First-login dashboard password |
| `JWT_SECRET` | auto-derived | Stable secret for dashboard session JWTs (auto-derived from environment on serverless; set explicitly for custom secret) |
| `DATA_DIR` | `~/.9router` (Vercel: `/tmp/9router`) | Scratch dir (catalog cache, backups) |

## What works / what doesn't on Vercel

**Works:** the full dashboard, all `/v1`, `/v1beta`, `/codex`, `/responses`,
`/systemone` proxy endpoints (streaming included), API keys, combos, provider
connections, usage stats, model catalog sync.

**Not available on serverless** (they need a long-lived local machine and are
disabled automatically — the app detects `VERCEL` and skips them):
- MITM proxy (`localhost:20128` forwarding, cert install, tool DNS hijack)
- Cloudflare tunnel / Tailscale funnel auto-resume and their watchdogs
- Background schedulers tied to the desktop runtime

If you need those, run 9Router on a machine (CLI, Docker) and point your tools
at it — or use the Vercel deployment purely as the hosted dashboard/proxy.

## Function limits

`vercel.json` sets `maxDuration: 60` for all API routes. Long LLM streams can
outlive that on the Hobby plan — on Pro raise it in `vercel.json` (up to 300s
with fluid compute), e.g. `"maxDuration": 300`.

## Local development

```bash
npm install
npm run dev          # http://localhost:20127
npm test             # JSON store integration tests (29 tests)
```

The JSON document lives at `~/.9router/db/data.json`; delete it for a factory
reset. Safety backups (schema changes) go to `~/.9router/db/backups/`.

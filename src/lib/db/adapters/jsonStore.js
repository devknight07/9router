// Persistence backends for the JSON document store.
//
//   disk — DATA_DIR/db/data.json (default; local dev, Docker, CLI)
//   blob — a single JSON file in Vercel Blob (when BLOB_READ_WRITE_TOKEN is set)
//
// The blob backend is what makes the app deployable on Vercel: the serverless
// filesystem is ephemeral, but a Blob object survives redeployments, so every
// change made in the dashboard (API keys, provider connections, settings, …)
// keeps working after you ship an update. Nothing else about the storage
// format changes — it is still one JSON document.

import fs from "node:fs";
import path from "node:path";
import { JSON_DATA_FILE, DB_DIR } from "../paths.js";

const BLOB_KEY = process.env.DB_BLOB_KEY || "9router/db-data.json";
// How long a warm instance trusts its in-memory copy before re-reading the
// backend (multi-instance freshness on Vercel). 0 disables re-sync.
const SYNC_TTL_MS = parseInt(process.env.DB_JSON_SYNC_MS || "5000", 10);

export function resolveBackend() {
  const forced = (process.env.DB_JSON_BACKEND || "").toLowerCase();
  if (forced === "blob") return "blob";
  if (forced === "disk") return "disk";
  if (process.env.BLOB_READ_WRITE_TOKEN) return "blob";
  return "disk";
}

// ─── Disk backend ───────────────────────────────────────────────────────────

function diskRead() {
  try {
    if (!fs.existsSync(JSON_DATA_FILE)) return null;
    const text = fs.readFileSync(JSON_DATA_FILE, "utf-8");
    if (!text.trim()) return null;
    return JSON.parse(text);
  } catch (e) {
    // Corrupt file: keep it aside so nothing is silently destroyed, start fresh.
    console.warn(`[DB][json] data.json unreadable (${e.message}) — moved aside, starting fresh`);
    try {
      fs.renameSync(JSON_DATA_FILE, `${JSON_DATA_FILE}.corrupt-${Date.now()}`);
    } catch { /* ignore */ }
    return null;
  }
}

function diskWrite(doc) {
  fs.mkdirSync(DB_DIR, { recursive: true });
  const tmp = `${JSON_DATA_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(doc), "utf-8");
  fs.renameSync(tmp, JSON_DATA_FILE);
}

function diskMtime() {
  try { return fs.statSync(JSON_DATA_FILE).mtimeMs; } catch { return 0; }
}

// ─── Blob backend (Vercel Blob) ─────────────────────────────────────────────

async function blobClient() {
  const mod = await import("@vercel/blob");
  return mod;
}

async function blobRead() {
  // Hard timeout: a hung Blob fetch must never block DB init (and therefore
  // the entire server-side render / API response) indefinitely on Vercel.
  const BLOB_TIMEOUT_MS = parseInt(process.env.DB_BLOB_TIMEOUT_MS || "8000", 10);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), BLOB_TIMEOUT_MS);
  try {
    const { list } = await blobClient();
    const listing = await list({ prefix: BLOB_KEY, limit: 5, signal: controller.signal }).catch((e) => {
      throw new Error(`blob list failed: ${e.message}`);
    });
    const hit = (listing.blobs || []).find((b) => b.pathname === BLOB_KEY) || (listing.blobs || [])[0];
    if (!hit) return null;
    const res = await fetch(hit.url, { cache: "no-store", signal: controller.signal });
    if (!res.ok) throw new Error(`blob GET ${res.status}`);
    const text = await res.text();
    if (!text.trim()) return null;
    return JSON.parse(text);
  } catch (e) {
    const reason = e?.name === "AbortError" ? `timed out after ${BLOB_TIMEOUT_MS}ms` : e.message;
    console.warn(`[DB][json] blob read failed: ${reason}`);
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function blobWrite(doc) {
  const BLOB_TIMEOUT_MS = parseInt(process.env.DB_BLOB_TIMEOUT_MS || "8000", 10);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), BLOB_TIMEOUT_MS);
  try {
    const { put } = await blobClient();
    await put(BLOB_KEY, JSON.stringify(doc), {
      access: "public",
      addRandomSuffix: false,
      allowOverwrite: true,
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

// ─── Unified store ──────────────────────────────────────────────────────────

// state = { backend, doc, dirty, saving, flushQueued, lastSyncAt, lastFileMtime,
//           loadPromise, blobTime } — created once per process (see jsonAdapter).
export function createState() {
  return {
    backend: resolveBackend(),
    doc: null,
    dirty: false,
    saving: false,
    flushQueued: false,
    lastSyncAt: 0,
    lastFileMtime: 0,
  };
}

export function backendLabel(state) {
  return state.backend === "blob" ? `json-blob(${BLOB_KEY})` : `json-disk(${JSON_DATA_FILE})`;
}

export async function loadDoc(state) {
  if (state.backend === "blob") {
    state.doc = await blobRead();
  } else {
    state.doc = diskRead();
    state.lastFileMtime = diskMtime();
  }
  state.lastSyncAt = Date.now();
  return state.doc;
}

export async function writeDoc(state, doc) {
  if (state.backend === "blob") {
    await blobWrite(doc);
    state.lastSyncAt = Date.now();
  } else {
    diskWrite(doc);
    state.lastFileMtime = diskMtime();
    state.lastSyncAt = Date.now();
  }
}

// Coalescing flush: at most one write in flight. On failure the document
// stays dirty and is retried by the next mutation or the next getAdapter()
// sync() — never an automatic hot loop.
function flushNow(state) {
  if (!state.dirty || state.saving) return Promise.resolve();
  state.saving = true;
  state.dirty = false;
  const doc = state.doc;
  return writeDoc(state, doc)
    .catch((e) => {
      state.dirty = true; // retried on next mutation / next sync()
      console.error(`[DB][json] persist failed (${state.backend}): ${e.message}`);
    })
    .finally(() => {
      state.saving = false;
    });
}

export function scheduleFlush(state) {
  state.dirty = true;
  if (state.flushQueued) return;
  state.flushQueued = true;
  queueMicrotask(() => {
    state.flushQueued = false;
    void flushNow(state);
  });
}

// Await-able flush for getAdapter(): guarantees the *previous* mutation has
// reached the backend before the next operation starts. Bounded wait — a hung
// backend must never block requests indefinitely.
export async function flushPending(state) {
  if (!state.dirty && !state.saving) return;
  if (state.flushQueued) {
    state.flushQueued = false;
    await flushNow(state);
  }
  const deadline = Date.now() + 15000;
  while (state.saving && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

// Re-read the backend when another process/instance may have written it.
// Returns true when a remote document was adopted (so callers can refresh
// derived metadata), false otherwise.
//  - blob: time-based TTL (cheap fetch only after TTL expiry)
//  - disk: mtime-based (another local process, e.g. the CLI, wrote the file)
export async function syncIfStale(state) {
  if (!state.doc) return false;
  const now = Date.now();

  if (state.backend === "disk") {
    if (SYNC_TTL_MS <= 0) return false;
    if (now - state.lastSyncAt < SYNC_TTL_MS) return false;
    const m = diskMtime();
    if (m === state.lastFileMtime) { state.lastSyncAt = now; return false; }
    const fresh = diskRead();
    state.lastFileMtime = diskMtime();
    state.lastSyncAt = now;
    if (fresh) { applyRemoteDoc(state, fresh); return true; }
    return false;
  }

  // blob backend
  if (SYNC_TTL_MS <= 0) return false;
  if (now - state.lastSyncAt < SYNC_TTL_MS) return false;
  state.lastSyncAt = now;
  if (state.dirty || state.saving) {
    await flushPending(state);
  }
  const fresh = await blobRead();
  if (fresh) {
    // Adopt remote only when it is newer than what we last wrote.
    const remoteAt = fresh.meta?.savedAt || 0;
    const localAt = state.doc.meta?.savedAt || 0;
    if (remoteAt >= localAt) { applyRemoteDoc(state, fresh); return true; }
  }
  return false;
}

function applyRemoteDoc(state, fresh) {
  if (!fresh || !fresh.tables) return;
  // Mutate in place — the adapter closure holds a reference to state.doc.
  state.doc.meta = fresh.meta || state.doc.meta;
  for (const key of Object.keys(state.doc.tables)) {
    if (!(key in fresh.tables)) continue;
    state.doc.tables[key].length = 0;
    for (const r of fresh.tables[key]) state.doc.tables[key].push(r);
  }
  for (const key of Object.keys(fresh.tables)) {
    if (!state.doc.tables[key]) state.doc.tables[key] = fresh.tables[key];
  }
}

// Stamp + persist right after a mutation so a mid-request freeze can't lose it.
export function persistAfterMutation(state) {
  if (state.doc?.meta) state.doc.meta.savedAt = Date.now();
  scheduleFlush(state);
}

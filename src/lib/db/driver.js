// JSON document store driver.
//
// 9router keeps all of its data (settings, provider connections, API keys,
// combos, usage, …) in ONE JSON document. The document is executed with the
// mini SQL engine in ./adapters/jsonEngine.js so every repo keeps writing the
// same SQL as before — only the storage engine changed:
//
//   disk  — DATA_DIR/db/data.json          (local dev, Docker, CLI)
//   blob  — one JSON file in Vercel Blob   (Vercel serverless, survives redeploys)
//
// The backend is picked automatically (blob when BLOB_READ_WRITE_TOKEN is
// present) and can be forced with DB_JSON_BACKEND=disk|blob. An existing
// legacy data.sqlite is imported once, so upgrading an old installation
// loses nothing.

import fs from "node:fs";
import { DATA_FILE, JSON_DATA_FILE, ensureDirs } from "./paths.js";
import { stripNullBytes } from "./helpers/nullBytes.js";

// Use global to survive Next.js dev hot-reload (module state resets on reload)
if (!global._dbAdapter) global._dbAdapter = { instance: null, initPromise: null, logged: false };
const state = global._dbAdapter;

// ─── Legacy SQLite import (one-time) ────────────────────────────────────────

async function importLegacySqlite(buildDoc) {
  try {
    const { createSqlJsAdapter } = await import("./adapters/sqljsAdapter.js");
    const legacy = await createSqlJsAdapter(DATA_FILE);
    try {
      for (const table of Object.keys(buildDoc.tables)) {
        try {
          buildDoc.tables[table] = legacy.all(`SELECT * FROM ${table}`);
        } catch {
          // Table missing in the legacy file — leave it empty.
        }
      }
    } finally {
      try { legacy.close(); } catch { /* ignore */ }
    }
    console.log(`[DB] Imported legacy data.sqlite → JSON store (${JSON_DATA_FILE})`);
    return buildDoc;
  } catch (e) {
    console.warn(`[DB] Legacy data.sqlite import failed (continuing with an empty store): ${e.message}`);
    return null;
  }
}

// ─── Adapter init ───────────────────────────────────────────────────────────

async function initAdapter() {
  ensureDirs();
  const { createJsonAdapter } = await import("./adapters/jsonAdapter.js");
  let adapter = await createJsonAdapter();

  // Fresh install on an old data folder? Pull the legacy SQLite content in
  // once so the switch to JSON is invisible to the user.
  if (!adapter._state.doc) {
    const { emptyDoc, buildRegistryFromSchema } = await import("./adapters/jsonEngine.js");
    let doc = emptyDoc(buildRegistryFromSchema());
    if (fs.existsSync(DATA_FILE)) {
      doc = (await importLegacySqlite(doc)) || doc;
    }
    adapter.importDoc(doc);
  }

  adapter = withNullByteSafeParams(adapter);

  if (!state.logged) {
    console.log(`[DB] Driver: ${adapter.driver}`);
    state.logged = true;
  }

  const { runMigrationOnce } = await import("./migrate.js");
  await runMigrationOnce(adapter);
  await adapter.flush();
  return adapter;
}

export async function getAdapter() {
  if (state.instance) {
    // Adopt writes from other processes/instances before this operation.
    await state.instance.sync();
    return state.instance;
  }
  if (!state.initPromise) state.initPromise = initAdapter().then((a) => { state.instance = a; return a; });
  return state.initPromise;
}

export function getAdapterSync() {
  if (!state.instance) throw new Error("[DB] adapter not initialized — await getAdapter() first");
  return state.instance;
}

/**
 * Make every bound string NUL-safe, once, for all drivers.
 *
 * JSON.stringify escapes control characters, so the JSON engine cannot trip
 * over an embedded NUL — but request payloads, tool output and diffs used to
 * break the SQLite drivers this engine replaced, and the guard keeps behavior
 * identical for anything downstream that re-serializes these values.
 *
 * @param {object} adapter
 * @returns {object} adapter with NUL-safe run/get/all
 */
function withNullByteSafeParams(adapter) {
  const clean = (params) => (Array.isArray(params) ? params.map(stripNullBytes) : params);
  return {
    ...adapter,
    run: (sql, params = []) => adapter.run(sql, clean(params)),
    get: (sql, params = []) => adapter.get(sql, clean(params)),
    all: (sql, params = []) => adapter.all(sql, clean(params)),
  };
}

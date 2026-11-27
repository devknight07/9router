// JSON-backed adapter — drop-in replacement for the SQLite adapters.
//
// Implements the same interface every repo expects:
//   run(sql, params) -> { changes, lastInsertRowid }
//   get(sql, params) -> row | undefined
//   all(sql, params) -> rows[]
//   exec(sql)        -> (CREATE/ALTER/PRAGMA/multi-statement)
//   transaction(fn)  -> sync callback with rollback-on-throw
// plus `sync()` (re-read backend if another instance wrote it) and
// `exportDoc()` (used by backup.js).

import {
  buildRegistryFromSchema,
  emptyDoc,
  ensureDocTables,
  mergeRegistry,
  execute,
  parseStatement,
  splitStatements,
  snapshotDoc,
} from "./jsonEngine.js";
import * as store from "./jsonStore.js";

export async function createJsonAdapter() {
  const registry = buildRegistryFromSchema();
  const state = store.createState();

  // Load the persisted document (disk file or blob), start empty when absent.
  const loaded = await store.loadDoc(state);
  if (loaded && loaded.tables) {
    state.doc = loaded;
  } else {
    state.doc = null; // caller (driver.js) may inject a legacy-imported doc
  }

  let doc = state.doc;

  function activeDoc() {
    if (!doc) {
      doc = emptyDoc(registry);
      state.doc = doc;
      store.persistAfterMutation(state);
    }
    return doc;
  }

  // Transaction frames for rollback-on-throw. Before a mutating statement runs
  // inside an open transaction, its target table's rows are snapshotted once
  // (copy-on-write) so a throw can restore the exact pre-transaction state.
  const txStack = [];

  function snapshotTable(table) {
    const frame = txStack[txStack.length - 1];
    if (!frame || frame.snapshots.has(table)) return;
    const rows = doc.tables[table] || [];
    frame.snapshots.set(table, rows.map((r) => ({ ...r })));
  }

  // Tables a statement may mutate (insert/update/delete target; subselects in
  // the WHERE clause are read-only). Called with a parsed AST.
  function mutationTargets(ast) {
    const out = new Set();
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.table) out.add(node.table);
      for (const v of Object.values(node)) walk(v);
    };
    walk(ast);
    return out;
  }

  function runStatement(sql, params = []) {
    const active = txStack[txStack.length - 1];
    if (active) {
      const { ast } = parseStatement(sql);
      if (ast.kind === "insert" || ast.kind === "update" || ast.kind === "delete") {
        for (const t of mutationTargets(ast)) snapshotTable(t);
      }
    }
    const touched = new Set();
    const result = execute(doc, registry, sql, params, touched);
    if (touched.size) store.persistAfterMutation(state);
    return result;
  }

  const adapter = {
    driver: `json (${store.backendLabel(state)})`,

    run(sql, params = []) {
      return runStatement(sql, params);
    },

    get(sql, params = []) {
      return runStatement(sql, params).rows[0];
    },

    all(sql, params = []) {
      return runStatement(sql, params).rows;
    },

    exec(sql) {
      for (const stmt of splitStatements(sql)) {
        runStatement(stmt, []);
      }
    },

    transaction(fn) {
      txStack.push({ snapshots: new Map(), touched: new Set() });
      try {
        const result = fn();
        txStack.pop();
        return result;
      } catch (err) {
        const frame = txStack.pop();
        // Roll back every table this transaction touched.
        for (const [table, snap] of frame.snapshots) {
          doc.tables[table] = snap;
        }
        if (frame.snapshots.size) store.persistAfterMutation(state);
        throw err;
      }
    },

    // Freshness: adopt writes from other processes/instances before this
    // process runs its next read/write (called from getAdapter()).
    async sync() {
      await store.flushPending(state);
      const stale = await store.syncIfStale(state);
      // A remote document may carry tables this instance has never seen
      // (rolling deploy with a newer schema) — register them so writes work.
      if (stale && doc) mergeRegistry(registry, doc.tables);
      return stale;
    },

    // Force-persist (used at import time and by tests).
    async flush() {
      await store.flushPending(state);
      if (state.dirty) {
        state.dirty = true;
        store.persistAfterMutation(state);
        await store.flushPending(state);
      }
    },

    // Whole-document snapshot for backup.js.
    exportDoc({ excludeTables = [] } = {}) {
      return snapshotDoc(activeDoc(), { excludeTables });
    },

    // Replace the in-memory document (legacy sqlite import path).
    importDoc(incoming) {
      doc = incoming;
      state.doc = doc;
      mergeRegistry(registry, doc.tables);
      ensureDocTables(doc, registry);
      store.persistAfterMutation(state);
    },

    _state: state,
  };

  return adapter;
}

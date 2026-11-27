// Child-process test for one-time imports (DATA_DIR must be set by the parent
// BEFORE these modules load — paths.js captures it at import time).
//   LEGACY_MODE=legacy-json    legacy db.json → JSON store
//   LEGACY_MODE=legacy-sqlite  legacy data.sqlite → JSON store
//   VERIFY_ONLY=1              boot an existing store, assert no duplicate import
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const mode = process.env.LEGACY_MODE;
const verifyOnly = process.env.VERIFY_ONLY === "1";

if (!verifyOnly) {
  if (mode === "legacy-json") {
    fs.writeFileSync(path.join(process.env.DATA_DIR, "db.json"), JSON.stringify({
      settings: { comboStrategy: "fallback", requireLogin: false },
      providerConnections: [{ id: "lc1", provider: "openai", authType: "apikey", name: "Legacy", apiKey: "legacy-key", isActive: true, createdAt: "2024-01-01T00:00:00.000Z", updatedAt: "2024-01-01T00:00:00.000Z" }],
      apiKeys: [{ id: "lk1", key: "sk_legacy", name: "L", machineId: "m", isActive: true, createdAt: "2024-01-01T00:00:00.000Z" }],
      combos: [],
      modelAliases: { x: "y" },
    }));
  } else if (mode === "legacy-sqlite") {
    // Build a legacy data.sqlite with sql.js, then let the driver import it.
    fs.mkdirSync(path.join(process.env.DATA_DIR, "db"), { recursive: true });
    const { createSqlJsAdapter } = await import("../src/lib/db/adapters/sqljsAdapter.js");
    const legacy = await createSqlJsAdapter(path.join(process.env.DATA_DIR, "db", "data.sqlite"));
    legacy.exec(`CREATE TABLE IF NOT EXISTS providerConnections (id TEXT PRIMARY KEY, provider TEXT NOT NULL, authType TEXT NOT NULL, name TEXT, email TEXT, priority INTEGER, isActive INTEGER DEFAULT 1, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL)`);
    legacy.exec(`CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL)`);
    legacy.run(`INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["sq1", "glm", "apikey", "Sqlite Legacy", null, 1, 1, JSON.stringify({ apiKey: "glm-sqlite-key" }), "2024-02-02T00:00:00.000Z", "2024-02-02T00:00:00.000Z"]);
    legacy.run(`INSERT OR REPLACE INTO settings(id, data) VALUES(1, ?)`, [JSON.stringify({ requireLogin: false })]);
    legacy.close();
    // ensure no JSON store exists yet
    fs.rmSync(path.join(process.env.DATA_DIR, "db", "data.json"), { force: true });
  } else {
    throw new Error(`unknown LEGACY_MODE: ${mode}`);
  }
}

// Boot the real driver — it should import the legacy data transparently.
const { getAdapter } = await import("../src/lib/db/driver.js");
const db = await getAdapter();
assert.ok(db.driver.startsWith("json"), `driver=${db.driver}`);

const conns = db.all(`SELECT * FROM providerConnections`);
assert.equal(conns.length, 1, `expected 1 connection, got ${conns.length}`);
if (mode === "legacy-json") {
  assert.equal(conns[0].name, "Legacy");
  assert.equal(conns[0].provider, "openai");
  assert.equal(JSON.parse(conns[0].data).apiKey, "legacy-key");
  if (!verifyOnly) {
    const keys = db.all(`SELECT key FROM apiKeys`);
    assert.ok(keys.some((k) => k.key === "sk_legacy"));
    const aliases = db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`);
    assert.equal(aliases.length, 1);
    assert.ok(fs.existsSync(path.join(process.env.DATA_DIR, "db", ".migrated-from-json")));
  }
} else {
  assert.equal(conns[0].name, "Sqlite Legacy");
  assert.equal(JSON.parse(conns[0].data).apiKey, "glm-sqlite-key");
  const settingsRow = db.get(`SELECT data FROM settings WHERE id = 1`);
  assert.ok(settingsRow, "settings imported from sqlite");
  assert.equal(JSON.parse(settingsRow.data).requireLogin, false);
}

// Everything must be persisted into the JSON document.
await db.flush();
const raw = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, "db", "data.json"), "utf-8"));
assert.equal(raw.meta.format, "9router-json-db");
assert.equal(raw.tables.providerConnections.length, 1);

console.log(`LEGACY-${mode}-OK${verifyOnly ? "-VERIFY" : ""}`);
process.exit(0);

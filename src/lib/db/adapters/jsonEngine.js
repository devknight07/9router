// Mini SQL engine over a JSON document — the storage backend for 9router.
//
// Replaces SQLite (bun:sqlite / better-sqlite3 / node:sqlite / sql.js) with a
// plain JSON document that can live on disk or in Vercel Blob, so the whole
// app can run on serverless platforms where native SQLite bindings and a
// writable filesystem are not available.
//
// The repos in ../repos/*.js keep writing standard SQL. This module parses and
// executes exactly the SQL subset they use:
//
//   SELECT [DISTINCT] * | cols | COUNT(*) | MAX(col) | MIN(col) | SUM(col)
//     [FROM table] [WHERE cond] [ORDER BY col [ASC|DESC]] [LIMIT n] [OFFSET n]
//   INSERT [OR REPLACE | OR IGNORE] INTO t (cols) VALUES (...)
//     [ON CONFLICT (cols) DO UPDATE SET col = excluded.col, ...]
//   UPDATE t SET col = ?, ... [WHERE cond]
//   DELETE FROM t [WHERE cond]
//   CREATE TABLE IF NOT EXISTS ...   /  CREATE [UNIQUE] INDEX IF NOT EXISTS ...
//   ALTER TABLE t ADD [COLUMN] c <def>
//   PRAGMA table_info(t)
//
// Conditions support =, !=, <>, >, <, >=, <=, IS [NOT] NULL, [NOT] LIKE,
// [NOT] IN (list | subselect), COALESCE(a, b, ...) and AND/OR chains.
//
// Data model: doc = { meta: {...}, tables: { [name]: [row, ...] } }.
// Table metadata (primary keys, autoincrement, uniques, defaults) comes from
// ../schema.js TABLES and is extended at runtime by ALTER TABLE statements.

import { TABLES } from "../schema.js";

// ─── Table registry ─────────────────────────────────────────────────────────

function tableDefToMeta(def) {
  const columns = {};
  let autoCol = null;
  for (const [col, typeDef] of Object.entries(def.columns || {})) {
    const t = String(typeDef);
    const meta = {
      type: /INTEGER/i.test(t) ? "INTEGER" : /REAL/i.test(t) ? "REAL" : "TEXT",
      pk: /PRIMARY KEY/i.test(t),
      unique: /UNIQUE/i.test(t),
      notnull: /NOT NULL/i.test(t),
      autoincrement: /AUTOINCREMENT/i.test(t),
      default: undefined,
    };
    if (meta.autoincrement) autoCol = col;
    const dm = t.match(/DEFAULT\s+('(?:[^']|'')*'|-?\d+(?:\.\d+)?)/i);
    if (dm) {
      meta.default = dm[1].startsWith("'")
        ? dm[1].slice(1, -1).replace(/''/g, "'")
        : Number(dm[1]);
    }
    columns[col] = meta;
  }
  let pkCols = Object.keys(columns).filter((c) => columns[c].pk);
  if (def.primaryKey) {
    // Composite form, e.g. kv: "PRIMARY KEY (scope, key)"
    const m = String(def.primaryKey).match(/\(([^)]+)\)/);
    if (m) pkCols = m[1].split(",").map((s) => s.trim());
  }
  return { columns, pkCols, autoCol };
}

export function buildRegistryFromSchema() {
  const registry = {};
  for (const [name, def] of Object.entries(TABLES)) {
    registry[name] = tableDefToMeta(def);
  }
  return registry;
}

// Merge registry entries that the doc knows about but the current schema.js
// does not (tables created by a previous runtime via CREATE TABLE).
function mergeRegistry(registry, docTables) {
  for (const name of Object.keys(docTables || {})) {
    if (!registry[name]) registry[name] = { columns: {}, pkCols: [], autoCol: null };
  }
}

// ─── Document helpers ───────────────────────────────────────────────────────

export function emptyDoc(registry) {
  const tables = {};
  for (const name of Object.keys(registry)) tables[name] = [];
  return {
    meta: { format: "9router-json-db", version: 1, engine: "json" },
    tables,
  };
}

export function ensureDocTables(doc, registry) {
  if (!doc.meta) doc.meta = { format: "9router-json-db", version: 1 };
  if (!doc.tables) doc.tables = {};
  for (const name of Object.keys(registry)) {
    if (!Array.isArray(doc.tables[name])) doc.tables[name] = [];
  }
}

// Deep-copy a document (used by exportDoc / transaction snapshots of whole docs).
export function cloneDoc(doc) {
  return JSON.parse(JSON.stringify(doc));
}

export function snapshotDoc(doc, { excludeTables = [] } = {}) {
  const excluded = new Set(excludeTables);
  const tables = {};
  for (const [name, rows] of Object.entries(doc.tables || {})) {
    if (!excluded.has(name)) tables[name] = rows;
  }
  return {
    meta: { ...doc.meta, exportedAt: new Date().toISOString() },
    tables: JSON.parse(JSON.stringify(tables)),
  };
}

// ─── Tokenizer ──────────────────────────────────────────────────────────────

function tokenize(sql) {
  const tokens = [];
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'" || c === '"' || c === "`") {
      let j = i + 1;
      let out = "";
      while (j < n) {
        if (sql[j] === c) {
          if (sql[j + 1] === c) { out += c; j += 2; continue; }
          break;
        }
        out += sql[j];
        j++;
      }
      if (j >= n) throw new Error("json-sql: unterminated quoted string");
      tokens.push({ type: c === "'" ? "string" : "ident", value: out });
      i = j + 1;
      continue;
    }
    if (c === "?") { tokens.push({ type: "param" }); i++; continue; }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(sql[i + 1] || ""))) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxX.eE+]/.test(sql[j])) {
        if ((sql[j] === "+" || sql[j] === "-") && !/[eE]/.test(sql[j - 1])) break;
        j++;
      }
      tokens.push({ type: "number", value: Number(sql.slice(i, j)) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(sql[j])) j++;
      tokens.push({ type: "word", value: sql.slice(i, j) });
      i = j;
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (two === ">=" || two === "<=" || two === "!=" || two === "<>") {
      tokens.push({ type: "op", value: two === "<>" ? "!=" : two });
      i += 2;
      continue;
    }
    if ("=<>(),;*".includes(c)) { tokens.push({ type: "op", value: c }); i++; continue; }
    if (c === ".") { tokens.push({ type: "op", value: "." }); i++; continue; }
    throw new Error(`json-sql: unexpected character '${c}' near: ${sql.slice(Math.max(0, i - 20), i + 20)}`);
  }
  return tokens;
}

// ─── Parser ─────────────────────────────────────────────────────────────────

class Parser {
  constructor(tokens, sql) {
    this.tokens = tokens;
    this.pos = 0;
    this.sql = sql;
    this.paramCount = 0;
  }

  peek(offset = 0) { return this.tokens[this.pos + offset]; }
  next() { return this.tokens[this.pos++]; }

  isKw(kw, offset = 0) {
    const t = this.peek(offset);
    return t && t.type === "word" && t.value.toUpperCase() === kw;
  }

  eatKw(kw) {
    if (this.isKw(kw)) { this.pos++; return true; }
    return false;
  }

  expectKw(kw) {
    if (!this.eatKw(kw)) throw new Error(`json-sql: expected ${kw} in: ${this.sql.slice(0, 120)}`);
  }

  isOp(op, offset = 0) {
    const t = this.peek(offset);
    return t && t.type === "op" && t.value === op;
  }

  eatOp(op) {
    if (this.isOp(op)) { this.pos++; return true; }
    return false;
  }

  identifier() {
    const t = this.next();
    if (!t) throw new Error(`json-sql: unexpected end of statement in: ${this.sql.slice(0, 120)}`);
    if (t.type === "word" || t.type === "ident") return t.value;
    throw new Error(`json-sql: expected identifier, got ${JSON.stringify(t.value)} in: ${this.sql.slice(0, 120)}`);
  }

  parseStmt() {
    if (this.isKw("SELECT")) return this.parseSelect();
    if (this.isKw("INSERT")) return this.parseInsert();
    if (this.isKw("UPDATE")) return this.parseUpdate();
    if (this.isKw("DELETE")) return this.parseDelete();
    if (this.isKw("CREATE")) return this.parseCreate();
    if (this.isKw("ALTER")) return this.parseAlter();
    if (this.isKw("PRAGMA")) return this.parsePragma();
    if (this.isKw("ATTACH") || this.isKw("DETACH")) {
      while (this.pos < this.tokens.length) this.next();
      return { kind: "noop" };
    }
    if (this.isKw("BEGIN") || this.isKw("COMMIT") || this.isKw("ROLLBACK") || this.isKw("SAVEPOINT") || this.isKw("RELEASE")) {
      while (this.pos < this.tokens.length) this.next();
      return { kind: "noop" };
    }
    throw new Error(`json-sql: unsupported statement: ${this.sql.slice(0, 120)}`);
  }

  parseSelect() {
    this.expectKw("SELECT");
    const distinct = this.eatKw("DISTINCT");
    const items = [];
    if (this.eatOp("*")) {
      items.push({ type: "star" });
    } else {
      do {
        items.push(this.parseSelectItem());
      } while (this.eatOp(","));
    }
    let table = null;
    if (this.eatKw("FROM")) table = this.identifier();
    let where = null;
    if (this.eatKw("WHERE")) where = this.parseExpr();
    const orderBy = [];
    if (this.eatKw("ORDER")) {
      this.expectKw("BY");
      do {
        const col = this.identifier();
        let dir = "ASC";
        if (this.eatKw("DESC")) dir = "DESC";
        else this.eatKw("ASC");
        orderBy.push({ col, dir });
      } while (this.eatOp(","));
    }
    let limit = null;
    if (this.eatKw("LIMIT")) limit = this.parseScalar();
    let offset = null;
    if (this.eatKw("OFFSET")) offset = this.parseScalar();
    return { kind: "select", distinct, items, table, where, orderBy, limit, offset };
  }

  parseSelectItem() {
    const t = this.peek();
    if (t && t.type === "word") {
      const next = this.peek(1);
      // Function call: COUNT(*) AS c, MAX(col) AS m, ...
      if (next && next.type === "op" && next.value === "(") {
        const fn = this.identifier().toUpperCase();
        this.eatOp("(");
        let arg = null;
        if (!this.isOp(")")) {
          if (this.eatOp("*")) arg = { type: "star" };
          else arg = this.parseScalar();
        }
        this.eatOp(")");
        const alias = this.eatKw("AS") ? this.identifier() : fn.toLowerCase();
        return { type: "fn", fn, arg, alias };
      }
    }
    const col = this.parseScalar();
    let alias = null;
    if (this.eatKw("AS")) alias = this.identifier();
    return { type: "scalar", expr: col, alias };
  }

  parseInsert() {
    this.expectKw("INSERT");
    let conflict = null; // "replace" | "ignore" | null
    if (this.eatKw("OR")) {
      if (this.eatKw("REPLACE")) conflict = "replace";
      else if (this.eatKw("IGNORE")) conflict = "ignore";
      else throw new Error("json-sql: INSERT OR <REPLACE|IGNORE> expected");
    }
    this.expectKw("INTO");
    const table = this.identifier();
    this.eatOp("(");
    const columns = [];
    do {
      columns.push(this.identifier());
    } while (this.eatOp(","));
    this.eatOp(")");
    this.expectKw("VALUES");
    const values = [];
    do {
      this.eatOp("(");
      const tuple = [];
      do {
        tuple.push(this.parseScalar());
      } while (this.eatOp(","));
      this.eatOp(")");
      values.push(tuple);
    } while (this.eatOp(","));

    let onConflict = null;
    if (this.eatKw("ON")) {
      this.expectKw("CONFLICT");
      this.eatOp("(");
      const target = [];
      do {
        target.push(this.identifier());
      } while (this.eatOp(","));
      this.eatOp(")");
      this.expectKw("DO");
      if (this.eatKw("NOTHING")) {
        onConflict = { action: "nothing", target };
      } else {
        this.expectKw("UPDATE");
        this.expectKw("SET");
        const sets = [];
        do {
          const col = this.identifier();
          this.eatOp("=");
          const value = this.parseSetSource();
          sets.push({ col, value });
        } while (this.eatOp(","));
        onConflict = { action: "update", target, sets };
      }
    }
    return { kind: "insert", table, columns, values, orReplace: conflict === "replace", orIgnore: conflict === "ignore", onConflict };
  }

  // Value on the right side of SET: scalar or excluded.col
  parseSetSource() {
    if (this.isKw("EXCLUDED")) {
      this.pos++;
      this.eatOp(".");
      const col = this.identifier();
      return { type: "excluded", col };
    }
    return this.parseScalar();
  }

  parseUpdate() {
    this.expectKw("UPDATE");
    const table = this.identifier();
    this.expectKw("SET");
    const sets = [];
    do {
      const col = this.identifier();
      this.eatOp("=");
      sets.push({ col, value: this.parseSetSource() });
    } while (this.eatOp(","));
    let where = null;
    if (this.eatKw("WHERE")) where = this.parseExpr();
    return { kind: "update", table, sets, where };
  }

  parseDelete() {
    this.expectKw("DELETE");
    this.expectKw("FROM");
    const table = this.identifier();
    let where = null;
    if (this.eatKw("WHERE")) where = this.parseExpr();
    return { kind: "delete", table, where };
  }

  parseCreate() {
    this.expectKw("CREATE");
    let unique = false;
    if (this.eatKw("UNIQUE")) unique = true;
    if (this.eatKw("TABLE")) {
      if (this.eatKw("IF")) {
        this.expectKw("NOT");
        this.expectKw("EXISTS");
      }
      const name = this.identifier();
      this.eatOp("(");
      const columnDefs = [];
      do {
        // colName TYPE constraints... (may contain parenthesized exprs like CHECK (id = 1))
        const col = this.identifier();
        let def = "";
        let depth = 0;
        while (this.pos < this.tokens.length) {
          const t = this.peek();
          if (t.type === "op") {
            if (t.value === "(") depth++;
            else if (t.value === ")") {
              if (depth === 0) break;
              depth--;
            } else if (t.value === "," && depth === 0) break;
          }
          this.next();
          def += (def ? " " : "") + (t.type === "string" ? `'${t.value}'` : String(t.value));
        }
        columnDefs.push({ name: col, def });
      } while (this.eatOp(","));
      this.eatOp(")");
      return { kind: "createTable", name, columnDefs };
    }
    // CREATE [UNIQUE] INDEX [IF NOT EXISTS] name ON table (cols)
    this.expectKw("INDEX");
    if (this.eatKw("IF")) {
      this.expectKw("NOT");
      this.expectKw("EXISTS");
    }
    while (this.pos < this.tokens.length) this.next(); // name ON table (cols) → irrelevant (in-memory scan)
    return { kind: "createIndex", unique };
  }

  parseAlter() {
    this.expectKw("ALTER");
    this.expectKw("TABLE");
    const table = this.identifier();
    this.expectKw("ADD");
    this.eatKw("COLUMN");
    const col = this.identifier();
    let def = "";
    while (this.pos < this.tokens.length && !this.isOp(",") && !this.isOp(";")) {
      const t = this.next();
      def += (def ? " " : "") + (t.type === "string" ? `'${t.value}'` : String(t.value));
    }
    return { kind: "alterAddColumn", table, col, def };
  }

  parsePragma() {
    this.expectKw("PRAGMA");
    const name = this.identifier();
    if (this.eatOp("(")) {
      const arg = this.identifier();
      this.eatOp(")");
      return { kind: "pragma", name: name.toLowerCase(), arg };
    }
    while (this.pos < this.tokens.length) this.next();
    return { kind: "pragma", name: name.toLowerCase(), arg: null };
  }

  // ── Conditions ──
  parseExpr() {
    let left = this.parseCond();
    while (this.eatKw("AND") || this.eatKw("OR")) {
      const joiner = this.tokens[this.pos - 1].value.toUpperCase();
      const right = this.parseCond();
      left = { type: "logic", joiner, left, right };
    }
    return left;
  }

  parseCond() {
    const left = this.parseScalar();
    if (this.eatKw("IS")) {
      const negated = this.eatKw("NOT");
      this.expectKw("NULL");
      return { type: "isnull", operand: left, negated };
    }
    if (this.eatKw("NOT")) {
      if (this.eatKw("LIKE")) return { type: "like", operand: left, pattern: this.parseScalar(), negated: true };
      if (this.eatKw("IN")) return { type: "in", operand: left, list: this.parseInList(), negated: true };
      throw new Error("json-sql: expected LIKE or IN after NOT");
    }
    if (this.eatKw("LIKE")) return { type: "like", operand: left, pattern: this.parseScalar(), negated: false };
    if (this.eatKw("IN")) return { type: "in", operand: left, list: this.parseInList(), negated: false };
    const t = this.peek();
    if (t && t.type === "op" && ["=", "!=", ">", "<", ">=", "<="].includes(t.value)) {
      const op = this.next().value;
      const right = this.parseScalar();
      return { type: "cmp", op, left, right };
    }
    throw new Error(`json-sql: unsupported condition near: ${this.sql.slice(0, 120)}`);
  }

  parseInList() {
    this.eatOp("(");
    if (this.isKw("SELECT")) {
      const sub = this.parseSelect();
      this.eatOp(")");
      return { sub };
    }
    const values = [];
    do {
      values.push(this.parseScalar());
    } while (this.eatOp(","));
    this.eatOp(")");
    return { values };
  }

  parseScalar() {
    const t = this.peek();
    if (!t) throw new Error(`json-sql: unexpected end of statement: ${this.sql.slice(0, 120)}`);
    if (t.type === "param") { this.pos++; this.paramCount++; return { type: "param", index: this.paramCount - 1 }; }
    if (t.type === "string") { this.pos++; return { type: "literal", value: t.value }; }
    if (t.type === "number") { this.pos++; return { type: "literal", value: t.value }; }
    if (t.type === "word") {
      const upper = t.value.toUpperCase();
      if (upper === "NULL") { this.pos++; return { type: "literal", value: null }; }
      if (upper === "TRUE") { this.pos++; return { type: "literal", value: true }; }
      if (upper === "FALSE") { this.pos++; return { type: "literal", value: false }; }
      if (upper === "COALESCE") {
        this.pos++;
        this.eatOp("(");
        const args = [];
        do {
          args.push(this.parseScalar());
        } while (this.eatOp(","));
        this.eatOp(")");
        return { type: "coalesce", args };
      }
      // Column (possibly table.col)
      this.pos++;
      if (this.eatOp(".")) return { type: "column", name: this.identifier() };
      return { type: "column", name: t.value };
    }
    throw new Error(`json-sql: unexpected token ${JSON.stringify(t.value)} in: ${this.sql.slice(0, 120)}`);
  }
}

// ─── Value helpers ──────────────────────────────────────────────────────────

function isNull(v) { return v === null || v === undefined; }

function normalizeVal(v) {
  if (v === true) return 1;
  if (v === false) return 0;
  return v;
}

function eq(a, b) {
  a = normalizeVal(a);
  b = normalizeVal(b);
  if (isNull(a) || isNull(b)) return false; // SQL: NULL compares as unknown
  if (typeof a === "number" && typeof b === "number") return a === b;
  if (typeof a === "string" && typeof b === "string") return a === b;
  // Cross-type: try numeric coercion (SQLite affinity is loose)
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return na === nb;
  return String(a) === String(b);
}

function compare(a, b) {
  a = normalizeVal(a);
  b = normalizeVal(b);
  if (isNull(a) && isNull(b)) return 0;
  if (isNull(a)) return -1; // NULLs sort first ASC
  if (isNull(b)) return 1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  const na = Number(a);
  const nb = Number(b);
  if (typeof a === "number" || typeof b === "number") {
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
  }
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function likeToRegex(pattern) {
  const escaped = String(pattern).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/%/g, ".*").replace(/_/g, ".")}$`, "i");
}

// Read a column out of a row, applying the table default for columns added by
// ALTER TABLE after the row was written (mirrors SQLite ADD COLUMN behavior).
function colValue(row, col, meta) {
  if (row && Object.prototype.hasOwnProperty.call(row, col)) return row[col];
  if (meta && meta.columns[col] && meta.columns[col].default !== undefined) return meta.columns[col].default;
  return null;
}

// ─── Executor ───────────────────────────────────────────────────────────────

function evalScalar(node, ctx, row, tableMeta) {
  switch (node.type) {
    case "literal":
      return node.value;
    case "param": {
      const v = ctx.params[node.index];
      if (v === undefined) throw new Error(`json-sql: missing parameter #${node.index + 1}`);
      return v;
    }
    case "column":
      return colValue(row, node.name, tableMeta);
    case "coalesce": {
      for (const a of node.args) {
        const v = evalScalar(a, ctx, row, tableMeta);
        if (!isNull(v)) return v;
      }
      return null;
    }
    default:
      throw new Error(`json-sql: cannot evaluate scalar node type '${node.type}'`);
  }
}

function evalCond(node, ctx, row, tableMeta) {
  switch (node.type) {
    case "logic": {
      const l = evalCond(node.left, ctx, row, tableMeta);
      if (node.joiner === "AND") return l && evalCond(node.right, ctx, row, tableMeta);
      return l || evalCond(node.right, ctx, row, tableMeta);
    }
    case "isnull": {
      const v = evalScalar(node.operand, ctx, row, tableMeta);
      return node.negated ? !isNull(v) : isNull(v);
    }
    case "cmp": {
      const a = evalScalar(node.left, ctx, row, tableMeta);
      const b = evalScalar(node.right, ctx, row, tableMeta);
      switch (node.op) {
        case "=": return eq(a, b);
        case "!=": return !isNull(a) && !isNull(b) ? !eq(a, b) : !isNull(a) !== isNull(b);
        case ">": return !isNull(a) && !isNull(b) && compare(a, b) > 0;
        case "<": return !isNull(a) && !isNull(b) && compare(a, b) < 0;
        case ">=": return !isNull(a) && !isNull(b) && compare(a, b) >= 0;
        case "<=": return !isNull(a) && !isNull(b) && compare(a, b) <= 0;
        default: throw new Error(`json-sql: unknown comparison operator ${node.op}`);
      }
    }
    case "like": {
      const v = evalScalar(node.operand, ctx, row, tableMeta);
      const p = evalScalar(node.pattern, ctx, row, tableMeta);
      const m = !isNull(v) && !isNull(p) && likeToRegex(p).test(String(v));
      return node.negated ? !m : m;
    }
    case "in": {
      const v = evalScalar(node.operand, ctx, row, tableMeta);
      let values = node.list.values;
      if (node.list.sub) {
        const sub = executeSelect(node.list.sub, ctx);
        values = sub.rows.map((r) => Object.values(r)[0]);
      } else {
        values = values.map((item) => evalScalar(item, ctx, row, tableMeta));
      }
      let found = values.some((item) => eq(v, item));
      return node.negated ? !found : found;
    }
    default:
      throw new Error(`json-sql: unknown condition type '${node.type}'`);
  }
}

function filterRows(rows, where, ctx, meta) {
  if (!where) return rows;
  return rows.filter((r) => evalCond(where, ctx, r, meta));
}

function sortRows(rows, orderBy, ctx, meta) {
  if (!orderBy?.length) return rows;
  return [...rows].sort((a, b) => {
    for (const { col, dir } of orderBy) {
      const c = compare(colValue(a, col, meta), colValue(b, col, meta));
      if (c !== 0) return dir === "DESC" ? -c : c;
    }
    return 0;
  });
}

function paginate(rows, limit, offset, ctx) {
  let out = rows;
  const off = offset ? Math.max(0, Math.trunc(Number(evalScalar(offset, ctx, null, null)) || 0)) : 0;
  if (off) out = out.slice(off);
  if (limit !== null && limit !== undefined) {
    const lim = Math.trunc(Number(evalScalar(limit, ctx, null, null)) || 0);
    out = out.slice(0, Math.max(0, lim));
  }
  return out;
}

function executeSelect(ast, ctx) {
  const meta = ast.table ? getMeta(ctx, ast.table) : null;
  let rows = ast.table ? ctx.doc.tables[ast.table] || [] : [];
  rows = filterRows(rows, ast.where, ctx, meta);

  // Aggregates
  const agg = ast.items.find((it) => it.type === "fn" && ["COUNT", "MAX", "MIN", "SUM"].includes(it.fn));
  if (agg) {
    const out = {};
    for (const it of ast.items) {
      if (it.type !== "fn") continue;
      const col = it.arg?.type === "star" ? null : it.arg?.name;
      if (it.fn === "COUNT") out[it.alias] = rows.length;
      else if (rows.length === 0) out[it.alias] = null;
      else if (it.fn === "MAX") out[it.alias] = rows.map((r) => colValue(r, col, meta)).sort(compare).pop();
      else if (it.fn === "MIN") out[it.alias] = rows.map((r) => colValue(r, col, meta)).sort(compare)[0];
      else if (it.fn === "SUM") out[it.alias] = rows.reduce((s, r) => s + (Number(colValue(r, col, meta)) || 0), 0);
    }
    return { rows: [out] };
  }

  if (ast.distinct) {
    const seen = new Set();
    const out = [];
    for (const r of rows) {
      const it = ast.items[0];
      const key = it.type === "scalar" ? JSON.stringify(evalScalar(it.expr, ctx, r, meta)) : JSON.stringify(r);
      if (!seen.has(key)) { seen.add(key); out.push(r); }
    }
    rows = out;
  }

  rows = sortRows(rows, ast.orderBy, ctx, meta);
  rows = paginate(rows, ast.limit, ast.offset, ctx);

  const hasStar = ast.items.some((it) => it.type === "star");
  if (hasStar) return { rows };
  return {
    rows: rows.map((r) => {
      const out = {};
      for (const it of ast.items) {
        if (it.type === "scalar") out[it.alias || columnAliasOf(it.expr)] = evalScalar(it.expr, ctx, r, meta);
        else if (it.type === "fn") out[it.alias] = evalScalar(it.arg, ctx, r, meta);
      }
      return out;
    }),
  };
}

function columnAliasOf(expr) {
  return expr.type === "column" ? expr.name : "value";
}

function getMeta(ctx, table) {
  const meta = ctx.registry[table];
  if (!meta) throw new Error(`json-sql: no such table: ${table}`);
  return meta;
}

function nextAutoId(rows, col) {
  let max = 0;
  for (const r of rows) {
    const v = Number(r[col]);
    if (Number.isFinite(v) && v > max) max = v;
  }
  return max + 1;
}

function findConflict(rows, meta, row) {
  if (meta.pkCols.length) {
    const hit = rows.find((r) => meta.pkCols.every((c) => eq(colValue(r, c, meta), row[c])));
    if (hit) return hit;
  }
  for (const [col, cm] of Object.entries(meta.columns)) {
    if (!cm.unique) continue;
    if (isNull(row[col])) continue;
    const hit = rows.find((r) => eq(colValue(r, col, meta), row[col]));
    if (hit) return hit;
  }
  return null;
}

function conflictColumn(rows, meta, row) {
  for (const [col, cm] of Object.entries(meta.columns)) {
    if (cm.unique && !isNull(row[col]) && rows.some((r) => eq(colValue(r, col, meta), row[col]))) return col;
  }
  return meta.pkCols[0] || "id";
}

function execInsert(ast, ctx) {
  const meta = getMeta(ctx, ast.table);
  const rows = ctx.doc.tables[ast.table];
  ctx.touched.add(ast.table);
  let changes = 0;
  let lastId = null;

  for (const tuple of ast.values) {
    if (tuple.length !== ast.columns.length) {
      throw new Error(`json-sql: ${tuple.length} values for ${ast.columns.length} columns`);
    }
    const row = {};
    ast.columns.forEach((col, i) => {
      row[col] = evalScalar(tuple[i], ctx, null, meta);
    });
    if (meta.autoCol && isNull(row[meta.autoCol])) {
      row[meta.autoCol] = nextAutoId(rows, meta.autoCol);
    }

    const hit = findConflict(rows, meta, row);
    if (hit) {
      if (ast.orReplace) {
        const idx = rows.indexOf(hit);
        rows[idx] = row;
        changes++;
        if (meta.autoCol && row[meta.autoCol] !== undefined) lastId = row[meta.autoCol];
      } else if (ast.onConflict?.action === "update") {
        for (const { col, value } of ast.onConflict.sets) {
          hit[col] = value.type === "excluded" ? row[value.col] : evalScalar(value, ctx, hit, meta);
        }
        changes++;
      } else if (ast.onConflict?.action === "nothing" || ast.orIgnore) {
        // skip
      } else {
        throw new Error(`UNIQUE constraint failed: ${ast.table}.${conflictColumn(rows, meta, row)}`);
      }
    } else {
      rows.push(row);
      changes++;
      if (meta.autoCol && !isNull(row[meta.autoCol])) lastId = row[meta.autoCol];
    }
  }
  return { changes, lastInsertRowid: lastId };
}

function execUpdate(ast, ctx) {
  const meta = getMeta(ctx, ast.table);
  const rows = ctx.doc.tables[ast.table];
  ctx.touched.add(ast.table);
  let changes = 0;
  for (const r of rows) {
    if (ast.where && !evalCond(ast.where, ctx, r, meta)) continue;
    for (const { col, value } of ast.sets) {
      r[col] = value.type === "excluded" ? r[value.col] : evalScalar(value, ctx, r, meta);
    }
    changes++;
  }
  return { changes, lastInsertRowid: null };
}

function execDelete(ast, ctx) {
  const meta = getMeta(ctx, ast.table);
  const rows = ctx.doc.tables[ast.table];
  ctx.touched.add(ast.table);
  const kept = [];
  let changes = 0;
  for (const r of rows) {
    if (ast.where && !evalCond(ast.where, ctx, r, meta)) { kept.push(r); continue; }
    changes++;
  }
  ctx.doc.tables[ast.table] = kept;
  return { changes, lastInsertRowid: null };
}

function parseColumnDef(def) {
  const meta = { type: "TEXT", pk: false, unique: false, notnull: false, autoincrement: false, default: undefined };
  if (/INTEGER/i.test(def)) meta.type = "INTEGER";
  if (/REAL/i.test(def)) meta.type = "REAL";
  if (/PRIMARY KEY/i.test(def)) meta.pk = true;
  if (/AUTOINCREMENT/i.test(def)) meta.autoincrement = true;
  if (/UNIQUE/i.test(def)) meta.unique = true;
  if (/NOT NULL/i.test(def)) meta.notnull = true;
  const dm = def.match(/DEFAULT\s+('(?:[^']|'')*'|-?\d+(?:\.\d+)?)/i);
  if (dm) {
    meta.default = dm[1].startsWith("'") ? dm[1].slice(1, -1).replace(/''/g, "'") : Number(dm[1]);
  }
  return meta;
}

function execCreateTable(ast, ctx) {
  if (ctx.doc.tables[ast.name]) return { changes: 0, lastInsertRowid: null };
  const columns = {};
  for (const c of ast.columnDefs) columns[c.name] = parseColumnDef(c.def);
  const pkCols = Object.keys(columns).filter((c) => columns[c].pk);
  ctx.registry[ast.name] = { columns, pkCols, autoCol: Object.keys(columns).find((c) => columns[c].autoincrement) || null };
  ctx.doc.tables[ast.name] = [];
  return { changes: 0, lastInsertRowid: null };
}

function execAlterAddColumn(ast, ctx) {
  const meta = getMeta(ctx, ast.table);
  if (meta.columns[ast.col]) return { changes: 0, lastInsertRowid: null };
  meta.columns[ast.col] = parseColumnDef(ast.def);
  return { changes: 0, lastInsertRowid: null };
}

function execPragma(ast, ctx) {
  if (ast.name === "table_info" && ast.arg) {
    const meta = ctx.registry[ast.arg];
    if (!meta) return { rows: [], changes: 0, lastInsertRowid: null };
    const rows = Object.entries(meta.columns).map(([name, m], cid) => ({
      cid,
      name,
      type: m.type,
      notnull: m.notnull ? 1 : 0,
      dflt_value: m.default === undefined ? null : m.default,
      pk: m.pk ? 1 : 0,
    }));
    return { rows, changes: 0, lastInsertRowid: null };
  }
  return { rows: [], changes: 0, lastInsertRowid: null };
}

// ─── Public entry points ────────────────────────────────────────────────────

// Parse one SQL statement (no trailing semicolon handling here).
export function parseStatement(sql) {
  const parser = new Parser(tokenize(sql), sql);
  const ast = parser.parseStmt();
  return { ast, paramCount: parser.paramCount };
}

// Split a multi-statement script on top-level semicolons.
export function splitStatements(sql) {
  const tokens = tokenize(sql);
  const parts = [];
  let current = "";
  for (const t of tokens) {
    if (t.type === "op" && t.value === ";") {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    if (t.type === "string") current += `'${t.value.replace(/'/g, "''")}'`;
    else if (t.type === "op") current += ` ${t.value} `;
    else current += (current && !current.endsWith(" ") ? " " : "") + t.value;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

// Execute a single statement against the document.
// ctx = { doc, registry, params, touched } — touched is a Set of mutated tables.
export function execute(doc, registry, sql, params = [], touched) {
  const ctx = { doc, registry, params, touched: touched || new Set() };
  const { ast } = parseStatement(sql);

  switch (ast.kind) {
    case "select": {
      if (!ast.table) return { rows: [], changes: 0, lastInsertRowid: null };
      return { ...executeSelect(ast, ctx), changes: 0, lastInsertRowid: null };
    }
    case "insert":
      return execInsert(ast, ctx);
    case "update":
      return execUpdate(ast, ctx);
    case "delete":
      return execDelete(ast, ctx);
    case "createTable":
      return execCreateTable(ast, ctx);
    case "createIndex":
      return { changes: 0, lastInsertRowid: null };
    case "alterAddColumn":
      return execAlterAddColumn(ast, ctx);
    case "pragma":
      return execPragma(ast, ctx);
    case "noop":
      return { changes: 0, lastInsertRowid: null };
    default:
      throw new Error(`json-sql: unsupported statement kind '${ast.kind}'`);
  }
}

export { mergeRegistry };

import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, truncateSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
    return nextResolve(specifier === "next/server" ? "next/server.js" : specifier, context);
  },
});

const home = realpathSync(mkdtempSync(join(tmpdir(), "codex-database-browse-")));
const previous = { CODEX_HOME: process.env.CODEX_HOME, CODEX_DB_DIRECTORY: process.env.CODEX_DB_DIRECTORY };
process.env.CODEX_HOME = home;
delete process.env.CODEX_DB_DIRECTORY;
after(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});
const { NextRequest } = await import("next/server");
const { inspectDatabase } = await import("../lib/database.ts");
const { GET: table } = await import("../app/api/table/route.ts");
const { GET: analyze } = await import("../app/api/analysis/route.ts");

function fixture(name, sql, large = false) {
  const path = join(home, name + ".sqlite");
  const db = new DatabaseSync(path);
  try { db.exec(sql); } finally { db.close(); }
  // A sparse file exercises the large-store path without writing 200 MiB.
  if (large) truncateSync(path, 200 * 1024 * 1024);
  return inspectDatabase(path);
}

async function get(handler, database, params = {}) {
  const response = handler(new NextRequest(`http://localhost/api/?${new URLSearchParams({ database: database.id, ...params })}`));
  const body = await response.json();
  assert.equal(response.status, 200, body.error);
  return body;
}

test("stale statistics cannot hide later pages or create an extra last page", async () => {
  const db = fixture("stale", `
    CREATE TABLE records (id INTEGER PRIMARY KEY);
    INSERT INTO records VALUES (1);
    ANALYZE;
    WITH RECURSIVE seq(id) AS (SELECT 2 UNION ALL SELECT id+1 FROM seq WHERE id < 100)
    INSERT INTO records SELECT id FROM seq;`, true);
  assert.equal(db.tables[0].rowEstimate, 1);
  const first = await get(table, db, { table: "records" });
  assert.equal(first.rows.length, 50);
  assert.equal(first.total, null);
  assert.equal(first.hasMore, true);
  const last = await get(table, db, { table: "records", page: "2" });
  assert.equal(last.rows.length, 50);
  assert.equal(last.hasMore, false);
  assert.equal(new Set([...first.rows, ...last.rows].map(row => row.id)).size, 100);
});

test("generated columns appear in the catalog and searches treat punctuation literally", async () => {
  const db = fixture("generated", `
    CREATE TABLE records (note TEXT, label TEXT AS (upper(note) || '!'), suffix TEXT AS (note || '?') STORED);
    INSERT INTO records VALUES ('A_ok'), ('AAok'), ('A%ok'), ('A!ok');`);
  assert.deepEqual(db.tables[0].columns.map(column => column.name), ["note", "label", "suffix"]);
  for (const [search, expected] of [["A_ok", "A_ok"], ["%", "A%ok"], ["A!ok", "A!ok"], ["A_OK!", "A_ok"], ["A_ok?", "A_ok"]]) {
    const data = await get(table, db, { table: "records", search });
    assert.equal(data.total, 1, search);
    assert.equal(data.rows[0].note, expected);
  }
});

test("quiet logs stay empty and a failed breakdown is distinct from an empty one", async () => {
  const logs = fixture("logs", "CREATE TABLE logs (ts INTEGER, level TEXT); INSERT INTO logs VALUES (1,'INFO')");
  const quiet = await get(analyze, logs);
  assert.deepEqual(quiet.activity, []);
  assert.deepEqual(quiet.breakdown, []);
  const older = await get(analyze, fixture("older", "CREATE TABLE logs (ts INTEGER)"));
  assert.deepEqual(older.activity, []);
  assert.equal(older.breakdown, null);
  const generic = await get(analyze, fixture("generic", "CREATE TABLE notes (content TEXT); INSERT INTO notes VALUES ('ok')"));
  assert.equal(generic.storageOnly, true);
  assert.deepEqual(generic.breakdown, [{ name: "notes", value: 1 }]);
});

test("daily activity groups by full calendar date even when a table has a name column", async () => {
  const db = fixture("automation", `
    CREATE TABLE automations (name TEXT, created_at INTEGER, status TEXT);
    INSERT INTO automations VALUES ('a', unixepoch('2025-01-02 12:00:00','utc'), 'ok'),
      ('b', unixepoch('2026-01-02 12:00:00','utc'), 'ok'), ('a', unixepoch('2026-01-02 12:00:00','utc'), 'ok');`);
  const result = await get(analyze, db);
  assert.deepEqual(result.activity, [{ name: "2025-01-02", value: 1 }, { name: "2026-01-02", value: 2 }]);
});

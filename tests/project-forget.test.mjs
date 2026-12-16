import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { zstdCompressSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";
import { forgetRequest } from "./fixtures/forget-api.mjs";
import { projectBytes, seedProjectMemory } from "./fixtures/project-memory.mjs";
import { memoryHash } from "../lib/memory.ts";

const roots = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "codex-project-preview-"));
  roots.push(home);
  return seedProjectMemory(home);
}
async function preview(fixture, directory = "/work/app") {
  const response = await forgetRequest(fixture, { action: "preview", selection: { kind: "project", directory } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json();
}
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

test("Forget API previews and refreshes exact project sections and database rows without any file writes", async () => {
  const source = fixture();
  const before = projectBytes(source.home);
  const plan = await preview(source, "/work/app/packages/../");
  assert.equal(plan.directory, "/work/app");
  assert.equal(plan.actionable, true, plan.reason);
  assert.deepEqual(plan.knownProjectScopes, ["/work/app", "/work/app/packages/ui", "/work/application"]);
  assert.deepEqual(plan.matchedSessionIds, ["app", "app-ui"]);
  assert.equal(plan.untouchedSessionCount, 2);
  assert.deepEqual(plan.sections.map(({ kind }) => kind).sort(), ["ad-hoc", "durable", "durable", "raw", "raw", "rollout", "rollout", "summary", "summary"]);
  assert.deepEqual(plan.database.rows, [
    { thread_id: "app", raw_memory: "Raw payload app", rollout_summary: "Rollout payload app", rollout_slug: "app", generated_at: 123, selected_for_phase2: 1 },
    { thread_id: "app-ui", raw_memory: "Raw payload app-ui", rollout_summary: "Rollout payload app-ui", rollout_slug: "app-ui", generated_at: 123, selected_for_phase2: 1 },
  ]);
  assert.equal(plan.database.path, join(source.home, "memories_1.sqlite"));
  assert.match(plan.database.expectedHash, /^[a-f0-9]{64}$/);
  assert.equal(plan.sections.some(({ content }) => content.includes("Separate billing credentials")), false);
  assert.deepEqual(plan.retainedShared.map(({ content }) => content.trim()), ["- Preserve accessible keyboard navigation."]);
  for (const section of plan.sections) assert.equal(readFileSync(join(source.root, section.path), "utf8").slice(section.startOffset, section.endOffset), section.content);
  assert.deepEqual(await preview(source), plan);
  const apply = await forgetRequest(source, { action: "apply", plan });
  assert.equal(apply.status, 400);
  assert.match((await apply.json()).error, /exact project directory/);
  assert.deepEqual(projectBytes(source.home), before);
});

test("invalid, absent, similarly named and corpus-wide project targets are explicit and read-only", async () => {
  const source = fixture();
  const before = projectBytes(source.home);
  for (const directory of ["", "work/app", "/work/app\n", "/work/app\0"]) {
    const plan = await preview(source, directory);
    assert.equal(plan.actionable, false);
    assert.match(plan.reason, /absolute project directory/);
  }
  for (const directory of ["/work/no-match", "/untrusted/free-text", "/untrusted/event"]) {
    const plan = await preview(source, directory);
    assert.equal(plan.actionable, false);
    assert.match(plan.reason, /No project Memories/);
  }
  const all = await preview(source, "/work");
  assert.equal(all.actionable, false);
  assert.match(all.reason, /every project-scoped Task Group/);
  const neighbor = await preview(source, "/work/application");
  assert.equal(neighbor.actionable, true, neighbor.reason);
  assert.deepEqual(neighbor.database.rows.map(({ thread_id }) => thread_id), ["neighbor"]);
  assert.equal(neighbor.sections.some(({ content }) => content.includes("routing deterministic")), false);
  assert.deepEqual(projectBytes(source.home), before);
});

test("missing or conflicting relevant provenance blocks the API preview", async () => {
  const source = fixture();
  const path = join(source.root, "MEMORY.md");
  const original = readFileSync(path, "utf8");
  writeFileSync(path, original.replace("cwd=/work/app;", "cwd=relative/app;"));
  let plan = await preview(source);
  assert.equal(plan.actionable, false);
  assert.match(plan.reason, /no valid applies_to/);
  writeFileSync(path, original);
  writeFileSync(join(source.home, "archived_sessions", "conflict.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "app", cwd: "/elsewhere" } }) + "\n");
  plan = await preview(source);
  assert.equal(plan.actionable, false);
  assert.match(plan.reason, /conflicting|unambiguous session/);
  rmSync(join(source.home, "archived_sessions", "conflict.jsonl"));
  rmSync(join(source.root, "rollout_summaries", "app.md"));
  plan = await preview(source);
  assert.equal(plan.actionable, false);
  assert.match(plan.reason, /referenced source rollout_summaries\/app.md is missing/);
});

test("a database-only collection cannot be erased by selecting the root or a common parent", async () => {
  const source = fixture();
  for (const entry of readdirSync(source.root)) rmSync(join(source.root, entry), { recursive: true });
  writeFileSync(join(source.home, "sessions/other.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "other", cwd: "/elsewhere" } }));
  const before = projectBytes(source.home);
  for (const directory of ["/", "/work"]) {
    const plan = await preview(source, directory);
    assert.equal(plan.actionable, false);
    assert.match(plan.reason, /root|complete corpus/i);
    assert.equal((await forgetRequest(source, { action: "apply", plan, confirmedDirectory: directory })).status, 400);
  }
  assert.equal((await preview(source)).actionable, true);
  assert.deepEqual(projectBytes(source.home), before);
});

test("a cascade into an unreviewed table rolls back the database and Markdown", async () => {
  const source = fixture();
  const db = new DatabaseSync(join(source.home, "memories_1.sqlite"));
  try {
    db.exec("CREATE TABLE annotations (id TEXT REFERENCES stage1_outputs(thread_id) ON DELETE CASCADE, note TEXT); INSERT INTO annotations VALUES ('app', 'unreviewed')");
    const plan = await preview(source);
    const before = projectBytes(source.root).map(([path, content]) => [path, content]);
    const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /outside the targeted/i);
    assert.equal(db.prepare("SELECT note FROM annotations").get().note, "unreviewed");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stage1_outputs").get().n, 3);
    assert.deepEqual(projectBytes(source.root).map(([path, content]) => [path, content]), before);
  } finally { db.close(); }
});

test("unknown database thread provenance and multiple active stores block instead of guessing", async () => {
  const source = fixture();
  const db = new DatabaseSync(join(source.home, "memories_1.sqlite"));
  db.prepare("INSERT INTO stage1_outputs VALUES (?, ?, ?, ?, ?, ?)").run("unknown", "payload", "summary", null, 123, 0);
  db.close();
  const before = projectBytes(source.home);
  const plan = await preview(source);
  assert.equal(plan.actionable, false);
  assert.match(plan.reason, /stage1_outputs thread unknown/);
  assert.deepEqual(projectBytes(source.home), before);
  copyFileSync(join(source.home, "memories_1.sqlite"), join(source.home, "memories_2.sqlite"));
  const ambiguous = await preview(source);
  assert.equal(ambiguous.actionable, false);
  assert.match(ambiguous.reason, /multiple memories databases/);
});

test("related Summary text and raw Memories without resolved project provenance are non-actionable", async () => {
  const source = fixture();
  const summaryPath = join(source.root, "memory_summary.md");
  const summary = readFileSync(summaryPath, "utf8");
  writeFileSync(summaryPath, summary.replace("Keep project routing deterministic.", "Keep project routing deterministic across nested URL paths."));
  let plan = await preview(source);
  assert.equal(plan.actionable, false);
  assert.match(plan.reason, /only has a related text match/);
  writeFileSync(summaryPath, summary);
  const rawPath = join(source.root, "raw_memories.md");
  writeFileSync(rawPath, readFileSync(rawPath, "utf8") + "\n## Thread `unknown`\n\n- Keep project routing deterministic.\n");
  const before = projectBytes(source.home);
  plan = await preview(source);
  assert.equal(plan.actionable, false);
  assert.match(plan.reason, /raw thread unknown/);
  assert.deepEqual(projectBytes(source.home), before);
});

test("preview leaves a live WAL database, its sidecars and scheduler jobs unchanged", async () => {
  const source = fixture();
  const db = new DatabaseSync(join(source.home, "memories_1.sqlite"));
  try {
    db.exec("PRAGMA journal_mode=WAL; UPDATE stage1_outputs SET raw_memory='Current WAL payload' WHERE thread_id='app'");
    const before = projectBytes(source.home);
    const plan = await preview(source);
    assert.equal(plan.actionable, true, plan.reason);
    assert.equal(plan.database.rows[0].raw_memory, "Current WAL payload");
    assert.deepEqual(projectBytes(source.home), before);
  } finally { db.close(); }
});

test("Project Apply requires exact confirmation and rejects stale file and row revisions without writes", async () => {
  for (const change of ["file", "row"]) {
    const source = fixture();
    const plan = await preview(source);
    const beforeConfirmation = projectBytes(source.home);
    for (const confirmedDirectory of [undefined, "/work/application", "/work/app/"]) {
      const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /exact project directory/);
    }
    assert.deepEqual(projectBytes(source.home), beforeConfirmation);
    if (change === "file") {
      writeFileSync(join(source.root, "raw_memories.md"), readFileSync(join(source.root, "raw_memories.md"), "utf8") + "\nConcurrent editor change.\n");
    } else {
      const db = new DatabaseSync(plan.database.path);
      db.exec("UPDATE stage1_outputs SET selected_for_phase2 = 0 WHERE thread_id = 'app'");
      db.close();
    }
    const before = projectBytes(source.home);
    const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: "/work/app" });
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /changed.*Refresh/);
    assert.deepEqual(projectBytes(source.home), before);
  }
});

for (const [link, prefix] of [["app.md", "- "], ["app.md", "* "], ["app\\.md", "- "], ["app&#46;md", ""], ["blockquote", "- "]]) {
  test(`a surviving link to ${link} blocks both workflows for protected text starting with "${prefix}"`, async () => {
    const source = fixture();
    fs.appendFileSync(join(source.root, "rollout_summaries/neighbor.md"), link === "blockquote"
      ? "\n> [background][src]\n>\n> [src]: app.md\n" : `\nSee [evidence](${link}).\n`);
    const app = join(source.root, "rollout_summaries/app.md");
    writeFileSync(app, readFileSync(app, "utf8").replace("- Keep", prefix + "Keep"));
    const before = projectBytes(source.home);
    const summary = readFileSync(join(source.root, "memory_summary.md"), "utf8");
    const selection = { summaryLine: summary.split("\n").findIndex(line => line.includes("Keep project routing")) + 1, expectedSummaryHash: memoryHash(summary) };
    const individual = await forgetRequest(source, { action: "preview", selection });
    assert.equal(individual.status, 200);
    for (const plan of [await individual.json(), await preview(source)]) {
      assert.equal(plan.actionable, false);
      assert.match(plan.reason, /neighbor\.md/);
      assert.match(plan.reason, /app\.md/);
      assert.ok(plan.retainedShared.some(section => section.path === "rollout_summaries/app.md"));
      assert.ok(!plan.sections.some(section => section.path === "rollout_summaries/app.md"));
      const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory });
      assert.equal(response.status, 400);
      assert.deepEqual(projectBytes(source.home), before);
    }
  });
}

for (const link of ["#thread-app", "raw_memories.md#thread-app"]) test(`a raw link to ${link} preserves only its target during Apply`, async () => {
  const source = fixture(), path = join(source.root, "raw_memories.md");
  fs.appendFileSync(path, `See [app](${link}).\n`);
  const plan = await preview(source);
  assert.equal(plan.actionable, true, plan.reason);
  assert.equal((await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory })).status, 200);
  assert.doesNotMatch(readFileSync(path, "utf8"), /## Thread `app-ui`/);
  assert.match(readFileSync(path, "utf8"), /## Thread `app`\n\n- Raw details for app\./);
});

test("a linked note can block either plan even when the exact text is outside a generated bullet", async () => {
  const source = fixture(), path = "extensions/ad_hoc/notes/routing.md";
  writeFileSync(join(source.root, path), "* Keep project routing deterministic.\n");
  writeFileSync(join(source.root, "index.md"), `[note](${path})\n`);
  const summary = readFileSync(join(source.root, "memory_summary.md"), "utf8");
  const selection = { summaryLine: summary.split("\n").findIndex(line => line.includes("Keep project routing")) + 1, expectedSummaryHash: memoryHash(summary) };
  const response = await forgetRequest(source, { action: "preview", selection });
  for (const plan of [await response.json(), await preview(source)]) {
    assert.equal(plan.actionable, false);
    assert.match(plan.reason, /routing\.md.*index\.md/);
  }
});

test("a conflicting outside owner blocks preview even when the selected group also lists the session", async () => {
  const source = fixture();
  fs.appendFileSync(join(source.root, "MEMORY.md"), "- rollout_summaries/app.md (thread_id=app)\n");
  writeFileSync(join(source.root, "rollout_summaries/app.md"), "thread_id: app\n\n- Independent evidence.\n");
  const plan = await preview(source);
  assert.equal(plan.actionable, false);
  assert.match(plan.reason, /conflict.*app/i);
});

test("referencing another project's note does not authorize replacing it with a tombstone", async () => {
  const source = fixture(), registry = join(source.root, "MEMORY.md");
  const path = "extensions/ad_hoc/notes/other.md", note = "- Separate billing credentials by tenant.\n";
  writeFileSync(join(source.root, path), note);
  writeFileSync(registry, readFileSync(registry, "utf8").replace("## Task 1: Delivery", `See [reference](${path}).\n\n## Task 1: Delivery`));
  const plan = await preview(source);
  assert.equal(plan.actionable, true, plan.reason);
  assert.equal((await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory })).status, 200);
  assert.equal(readFileSync(join(source.root, path), "utf8"), note);
});

test("outside Task Group ownership conflicts with the session start before database removal", async () => {
  const source = fixture(), registry = join(source.root, "MEMORY.md");
  writeFileSync(registry, readFileSync(registry, "utf8").replace("cwd=/work/app;", "cwd=/work/application;"));
  const before = projectBytes(source.home);
  const plan = await preview(source);
  assert.equal(plan.actionable, false);
  assert.match(plan.reason, /conflict.*app/i);
  assert.equal((await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory })).status, 400);
  assert.deepEqual(projectBytes(source.home), before);
});

test("a relative link with parentheses protects a rollout selected by session metadata alone", async () => {
  const source = fixture();
  const path = "rollout_summaries/app(1).md";
  writeFileSync(join(source.root, path), "thread_id: app\n\n- Keep project routing deterministic.\n");
  fs.appendFileSync(join(source.root, "rollout_summaries/neighbor.md"), "\nSee [evidence](app(1).md).\n");
  const plan = await preview(source);
  assert.equal(plan.actionable, false);
  assert.ok(plan.retainedShared.some(section => section.path === path));
  assert.match(plan.reason, /neighbor\.md/);
});

test("partly invalid outside scope cannot establish an independent copy", async () => {
  const source = fixture();
  const path = join(source.root, "MEMORY.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("cwd=/work/application;", "cwd=/work/application; cwd=relative;"));
  const plan = await preview(source);
  assert.equal(plan.actionable, false);
  assert.match(plan.reason, /Unresolved provenance/);
});

test("a session starting inside the project and continuing outside blocks Project Forget", async () => {
  const source = fixture();
  fs.appendFileSync(join(source.home, "sessions/app.jsonl"), JSON.stringify({ type: "turn_context", payload: { cwd: "/work/application" } }) + "\n");
  const before = projectBytes(source.home);
  const plan = await preview(source);
  assert.equal(plan.actionable, false);
  assert.match(plan.reason, /conflicting.*app/i);
  assert.equal((await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory })).status, 400);
  assert.deepEqual(projectBytes(source.home), before);
});

test("Project Apply reconciles both stores, preserves shared content and references, and records a verified backup", async () => {
  const source = fixture();
  const referencePath = "extensions/ad_hoc/notes/reference.md";
  writeFileSync(join(source.root, referencePath), "# Retained reference\n\nSee [source](../../../rollout_summaries/app-ui.md).\n");
  const sharedRollout = "thread_id: app-ui\n\n- Independent evidence.\n";
  writeFileSync(join(source.root, "rollout_summaries/app-ui.md"), sharedRollout);
  const rawPath = join(source.root, "raw_memories.md");
  const sharedRaw = "## Thread `app-ui`\n\n- See rollout_summaries/app-ui.md for details.\n\n";
  writeFileSync(rawPath, readFileSync(rawPath, "utf8").replace(/## Thread `app-ui`[^#]+/, sharedRaw));
  const plan = await preview(source);
  assert.equal(plan.actionable, true, plan.reason);
  assert.ok(plan.retainedShared.some(section => section.content === sharedRaw));
  assert.ok(plan.retainedShared.some(section => section.content === sharedRollout));
  const before = projectBytes(source.home);
  const untouched = (files) => files.filter(([path]) => /^(sessions|archived_sessions|sqlite)\//.test(path));
  const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  assert.equal(result.verification, "suppressed");
  assert.equal(result.removedDatabaseRows, 2);
  assert.equal(result.rolledBack, false);
  assert.deepEqual(untouched(projectBytes(source.home)), untouched(before));
  for (const path of ["memory_summary.md", "MEMORY.md", "raw_memories.md"]) assert.ok(existsSync(join(source.root, path)));
  assert.equal(existsSync(join(source.root, "rollout_summaries/app.md")), false);
  assert.equal(readFileSync(join(source.root, "rollout_summaries/app-ui.md"), "utf8"), sharedRollout);
  assert.match(readFileSync(join(source.root, referencePath), "utf8"), /app-ui\.md/);
  for (const path of ["memory_summary.md", "MEMORY.md"]) {
    const content = readFileSync(join(source.root, path), "utf8");
    assert.doesNotMatch(content, /Keep project routing|Reuse native controls/);
    assert.match(content, /Preserve accessible keyboard navigation/);
    assert.match(content, /Separate billing credentials/);
  }
  assert.doesNotMatch(readFileSync(rawPath, "utf8"), /Thread `app`/);
  assert.ok(readFileSync(rawPath, "utf8").includes(sharedRaw));
  const note = readFileSync(join(source.root, "extensions/ad_hoc/notes/routing.md"), "utf8");
  assert.doesNotMatch(note, /Keep project routing/);
  assert.match(note, /Separate billing credentials/);
  const db = new DatabaseSync(plan.database.path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT thread_id FROM stage1_outputs ORDER BY thread_id").all().map(({ thread_id }) => thread_id), ["neighbor"]);
    assert.deepEqual(db.prepare("SELECT * FROM jobs").all().map((row) => ({ ...row })), [{ kind: "memory", job_key: "app", status: "done" }]);
  } finally { db.close(); }
  const manifest = JSON.parse(readFileSync(result.manifestPath, "utf8"));
  assert.equal(manifest.status, "committed");
  assert.equal(manifest.directory, "/work/app");
  assert.deepEqual(manifest.database, plan.database);
  assert.deepEqual(manifest.paths, result.changedPaths);
  for (const { path, expectedHash } of manifest.files) {
    const backup = readFileSync(join(result.manifestPath, "..", "files", path), "utf8");
    assert.equal(memoryHash(backup), expectedHash);
    assert.equal(memoryHash(backup), plan.sourceRevisions.find((revision) => revision.path === path).expectedHash);
  }
  const tombstones = projectBytes(source.root).filter(([, content]) => content.includes("codex-explorer-forget:"));
  assert.equal(tombstones.length, 1);
  assert.match(tombstones[0][1].toString(), /action: delete/);
  assert.match(tombstones[0][1].toString(), /Memories assigned to \/work\/app/);
  const after = projectBytes(source.home);
  assert.equal((await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory })).status, 409);
  assert.deepEqual(projectBytes(source.home), after);
});

test("an intermediate database failure restores changed files and deleted rows from the backed-up revision", async () => {
  const source = fixture();
  const db = new DatabaseSync(join(source.home, "memories_1.sqlite"));
  db.exec("CREATE TRIGGER fail_second_delete BEFORE DELETE ON stage1_outputs WHEN OLD.thread_id = 'app-ui' AND NOT EXISTS (SELECT 1 FROM stage1_outputs WHERE thread_id = 'app') BEGIN SELECT RAISE(FAIL, 'forced intermediate failure'); END");
  const rows = db.prepare("SELECT * FROM stage1_outputs ORDER BY thread_id").all();
  const jobs = db.prepare("SELECT * FROM jobs").all();
  db.close();
  const plan = await preview(source);
  const before = projectBytes(source.root).map(([path, content]) => [path, content]);
  const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /rolled back: forced intermediate failure/);
  assert.deepEqual(projectBytes(source.root).map(([path, content]) => [path, content]), before);
  const restored = new DatabaseSync(plan.database.path, { readOnly: true });
  try {
    assert.deepEqual(restored.prepare("SELECT * FROM stage1_outputs ORDER BY thread_id").all(), rows);
    assert.deepEqual(restored.prepare("SELECT * FROM jobs").all(), jobs);
  } finally { restored.close(); }
  const backups = join(source.home, "memory-forget-backups");
  const manifest = JSON.parse(readFileSync(join(backups, readdirSync(backups)[0], "manifest.json"), "utf8"));
  assert.equal(manifest.status, "rolled-back");
  assert.ok(manifest.paths.length > 0);
  assert.deepEqual(manifest.database.rows, plan.database.rows);
  assert.deepEqual(manifest.rollbackFailures, []);
});

test("Project Apply includes committed WAL payloads and supports database-only Memory", async () => {
  for (const databaseOnly of [false, true]) {
    const source = fixture();
    if (databaseOnly) {
      for (const entry of readdirSync(source.root)) rmSync(join(source.root, entry), { recursive: true });
    }
    const live = new DatabaseSync(join(source.home, "memories_1.sqlite"));
    try {
      live.exec("PRAGMA journal_mode=WAL; UPDATE stage1_outputs SET raw_memory='Latest committed payload' WHERE thread_id='app'");
      const plan = await preview(source);
      assert.equal(plan.actionable, true, plan.reason);
      assert.equal(plan.database.rows[0].raw_memory, "Latest committed payload");
      if (databaseOnly) assert.equal(plan.sections.length, 0);
      const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory });
      assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
      const result = await response.json();
      assert.equal(result.removedDatabaseRows, 2);
      assert.equal(result.verification, "suppressed");
      assert.deepEqual(live.prepare("SELECT thread_id FROM stage1_outputs").all().map(({ thread_id }) => thread_id), ["neighbor"]);
      const manifest = JSON.parse(readFileSync(result.manifestPath, "utf8"));
      assert.equal(manifest.database.rows[0].raw_memory, "Latest committed payload");
      if (databaseOnly) assert.equal(existsSync(join(source.root, "MEMORY.md")), false);
    } finally { live.close(); }
  }
});


test("Project Forget API resolves compressed active and archived provenance without modifying sessions", async () => {
  const source = fixture();
  const expected = await preview(source);
  for (const [root, id] of [["sessions", "app"], ["archived_sessions", "app-ui"]]) {
    const path = join(source.home, root, `${id}.jsonl`);
    writeFileSync(`${path}.zst`, zstdCompressSync(readFileSync(path)));
    rmSync(path);
  }
  const before = projectBytes(source.home), actual = await preview(source);
  assert.deepEqual(actual.matchedSessionIds, expected.matchedSessionIds);
  assert.deepEqual(actual.database.rows, expected.database.rows);
  assert.equal(actual.actionable, true, actual.reason);
  assert.deepEqual(projectBytes(source.home), before);
});

for (const target of ["neighbor row", "scheduler job"]) test(`Project Apply rejects silent trigger changes to a ${target} and restores both stores`, async () => {
  const source = fixture();
  const db = new DatabaseSync(join(source.home, "memories_1.sqlite"));
  const change = target === "neighbor row" ? "UPDATE stage1_outputs SET raw_memory='unexpected side effect' WHERE thread_id='neighbor'" : "UPDATE jobs SET status='unexpected side effect'";
  db.exec(`CREATE TRIGGER silent_side_effect AFTER DELETE ON stage1_outputs WHEN OLD.thread_id='app' BEGIN ${change}; END`);
  const rows = db.prepare("SELECT * FROM stage1_outputs ORDER BY thread_id").all();
  const jobs = db.prepare("SELECT * FROM jobs").all();
  db.close();
  const plan = await preview(source);
  assert.equal(plan.actionable, true, plan.reason);
  const before = projectBytes(source.root).map(([path, content]) => [path, content]);
  const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory });
  assert.equal(response.status, 400);
  assert.deepEqual(projectBytes(source.root).map(([path, content]) => [path, content]), before);
  const restored = new DatabaseSync(plan.database.path, { readOnly: true });
  try {
    assert.deepEqual(restored.prepare("SELECT * FROM stage1_outputs ORDER BY thread_id").all(), rows);
    assert.deepEqual(restored.prepare("SELECT * FROM jobs").all(), jobs);
  } finally { restored.close(); }
  const backups = join(source.home, "memory-forget-backups");
  const manifest = JSON.parse(readFileSync(join(backups, readdirSync(backups)[0], "manifest.json"), "utf8"));
  assert.equal(manifest.status, "rolled-back");
  assert.deepEqual(manifest.rollbackFailures, []);
});

test("Project Forget retains rollout, raw-thread and ad-hoc sources referenced by both projects", async () => {
  const source = fixture();
  const sharedPaths = ["rollout_summaries/shared.md", "extensions/ad_hoc/notes/shared.md"];
  const references = "- rollout_summaries/shared.md (thread_id=shared)\n- extensions/ad_hoc/notes/shared.md\n";
  const durablePath = join(source.root, "MEMORY.md");
  let durable = readFileSync(durablePath, "utf8");
  for (const id of ["app", "neighbor"]) {
    const reference = `- rollout_summaries/${id}.md (thread_id=${id})\n`;
    durable = durable.replace(reference, reference + references);
  }
  writeFileSync(durablePath, durable);
  writeFileSync(join(source.root, sharedPaths[0]), "thread_id: shared\n\n# Shared source\n\n- Keep shared evidence intact.\n");
  writeFileSync(join(source.root, sharedPaths[1]), "# Shared source\n\n- Keep shared evidence intact.\n");
  writeFileSync(join(source.home, "sessions/shared.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "shared", cwd: "/work/application" } }) + "\n");
  const rawPath = join(source.root, "raw_memories.md");
  const rawShared = "## Thread `shared`\n\n- Keep shared raw evidence intact.\n";
  writeFileSync(rawPath, readFileSync(rawPath, "utf8") + "\n" + rawShared);
  const originals = sharedPaths.map(path => [path, readFileSync(join(source.root, path))]);
  const session = readFileSync(join(source.home, "sessions/shared.jsonl"));
  const plan = await preview(source);
  assert.equal(plan.actionable, true, plan.reason);
  for (const path of sharedPaths) assert.ok(plan.retainedShared.some(section => section.path === path));
  assert.ok(plan.retainedShared.some(section => section.path === "raw_memories.md" && section.content.includes(rawShared)));
  const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  for (const [path, content] of originals) assert.deepEqual(readFileSync(join(source.root, path)), content);
  assert.ok(readFileSync(rawPath, "utf8").includes(rawShared));
  assert.deepEqual(readFileSync(join(source.home, "sessions/shared.jsonl")), session);
});

test("a protected ad-hoc note with independent durable knowledge stays intact and gets a separate tombstone", async () => {
  const source = fixture();
  const path = "extensions/ad_hoc/notes/shared.md";
  const note = "- Preserve accessible keyboard navigation.\n";
  writeFileSync(join(source.root, path), note);
  const registry = join(source.root, "MEMORY.md");
  // The independent copy is an exact match, even though a second selected Memory is similar.
  writeFileSync(registry, readFileSync(registry, "utf8").replace("## Task 1: Delivery",
    "## Task 1: Delivery\n\n- " + path + "\n- Preserve accessible keyboard shortcuts. [Task 1]"));
  writeFileSync(join(source.root, "index.md"), "See [guidance](" + path + ").\n");
  const plan = await preview(source);
  assert.equal(plan.actionable, true, plan.reason);
  assert.ok(plan.retainedShared.some(section => section.path === path));
  const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const result = await response.json();
  assert.equal(readFileSync(join(source.root, path), "utf8"), note);
  assert.ok(!result.changedPaths.includes(path));
  assert.ok(!plan.sections.some(section => section.path === result.tombstonePath));
  const markers = projectBytes(source.root).filter(([, content]) => content.includes("codex-explorer-forget:"));
  assert.deepEqual(markers.map(([path]) => path), [result.tombstonePath]);
  assert.equal(readFileSync(registry, "utf8").split("Preserve accessible keyboard navigation.").length - 1, 1);
});

test("a neighboring project retains the raw evidence of its parent thread", async () => {
  const source = fixture();
  fs.appendFileSync(join(source.root, "MEMORY.md"), "- Refer to parent_thread_id=app for upstream evidence.\n");
  const plan = await preview(source);
  assert.equal(plan.actionable, true, plan.reason);
  assert.ok(plan.retainedShared.some(section => section.kind === "raw" && section.content.startsWith("## Thread `app`")));
  const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  assert.match(readFileSync(join(source.root, "raw_memories.md"), "utf8"), /## Thread `app`/);
});

test("Project Forget compares the complete rollout ID to session metadata", async () => {
  const source = fixture();
  const path = "rollout_summaries/neighbor-extra.md";
  const body = "thread_id: app_other\n\n- Evidence for the neighboring directory.\n";
  writeFileSync(join(source.home, "sessions/other.jsonl"), JSON.stringify({ type: "session_meta", payload: { id: "app_other", cwd: "/work/application" } }));
  writeFileSync(join(source.root, path), body);
  const plan = await preview(source);
  assert.equal(plan.actionable, true, plan.reason);
  assert.ok(!plan.sections.some(section => section.path === path));
  assert.equal((await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory })).status, 200);
  assert.equal(readFileSync(join(source.root, path), "utf8"), body);
});

test("a Task Group spanning selected and neighboring directories blocks Project Forget", async () => {
  const source = fixture(), path = join(source.root, "MEMORY.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("cwd=/work/app;", "cwd=/work/app; cwd=/work/application;"));
  const before = projectBytes(source.home);
  const plan = await preview(source);
  assert.equal(plan.actionable, false);
  assert.ok(plan.blockers.some(blocker => blocker.includes("spans this directory and another project")));
  const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory });
  assert.equal(response.status, 400);
  assert.deepEqual(projectBytes(source.home), before);
});

test("Project Apply revalidates unrelated source revisions changed during backup", async () => {
  const source = fixture(), path = join(source.root, "rollout_summaries/neighbor.md");
  const plan = await preview(source);
  const before = projectBytes(source.root).map(([path, content]) => [path, content]);
  const changed = readFileSync(path, "utf8") + "\nConcurrent unrelated evidence\n";
  const database = readFileSync(plan.database.path);
  const original = fs.writeFileSync;
  let edited = false;
  fs.writeFileSync = (destination, content, ...options) => {
    original(destination, content, ...options);
    if (!edited && String(destination).startsWith(join(source.home, "memory-forget-backups"))) {
      edited = true;
      original(path, changed);
    }
  };
  syncBuiltinESMExports();
  try {
    const response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory });
    assert.equal(response.status, 409);
    assert.equal(edited, true);
    assert.equal(readFileSync(path, "utf8"), changed);
    assert.deepEqual(projectBytes(source.root).filter(([path]) => path !== "rollout_summaries/neighbor.md").map(([path, content]) => [path, content]), before.filter(([path]) => path !== "rollout_summaries/neighbor.md"));
    assert.deepEqual(readFileSync(plan.database.path), database);
  } finally { fs.writeFileSync = original; syncBuiltinESMExports(); }
});

for (const failure of ["persisted file corruption", "rollback backup corruption", "late resurfaced Memory"]) test(`Project Apply rejects ${failure} without committing database deletions`, async () => {
  const source = fixture(), plan = await preview(source);
  const before = projectBytes(source.root).map(([path, content]) => [path, content]), durable = join(source.root, "MEMORY.md");
  const backupRoot = join(source.home, "memory-forget-backups");
  const database = new DatabaseSync(plan.database.path, { readOnly: true });
  const rows = database.prepare("SELECT * FROM stage1_outputs ORDER BY thread_id").all();
  const jobs = database.prepare("SELECT * FROM jobs").all();
  database.close();
  const corrupted = "# Corrupted surviving content\n", extra = "rollout_summaries/resurfaced.md";
  const rename = fs.renameSync;
  let injected = false, appliedDurable;
  fs.renameSync = (from, to) => {
    if (!injected && failure === "rollback backup corruption" && String(to) === join(source.root, "raw_memories.md")) {
      injected = true;
      writeFileSync(join(backupRoot, readdirSync(backupRoot)[0], "files", "MEMORY.md"), corrupted);
      throw new Error("Intermediate replacement failed");
    }
    rename(from, to);
    if (String(to) === durable) {
      appliedDurable = readFileSync(durable, "utf8");
      if (!injected && failure !== "rollback backup corruption") {
        injected = true;
        if (failure === "persisted file corruption") writeFileSync(durable, corrupted);
        else writeFileSync(join(source.root, extra), "# Concurrent positive copy\n\n- Keep project routing deterministic.\n");
      }
    }
  };
  syncBuiltinESMExports();
  let response;
  try { response = await forgetRequest(source, { action: "apply", plan, confirmedDirectory: plan.directory }); }
  finally { fs.renameSync = rename; syncBuiltinESMExports(); }
  assert.equal(injected, true);
  assert.equal(response.status, 400);
  const message = (await response.json()).error;
  assert.match(message, failure === "late resurfaced Memory" ? /still found targeted positive Memory/ : /rollback conflicts: MEMORY\.md/);
  const restored = new DatabaseSync(plan.database.path, { readOnly: true });
  try {
    assert.deepEqual(restored.prepare("SELECT * FROM stage1_outputs ORDER BY thread_id").all(), rows);
    assert.deepEqual(restored.prepare("SELECT * FROM jobs").all(), jobs);
  } finally { restored.close(); }
  const manifestPath = join(backupRoot, readdirSync(backupRoot)[0], "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const conflict = failure !== "late resurfaced Memory";
  assert.equal(manifest.status, conflict ? "rollback-conflict" : "rolled-back");
  assert.deepEqual(manifest.rollbackFailures, conflict ? ["MEMORY.md"] : []);
  const unaffected = ([path]) => path !== extra && !(conflict && path === "MEMORY.md");
  assert.deepEqual(projectBytes(source.root).map(([path, content]) => [path, content]).filter(unaffected), before.filter(unaffected));
  if (failure === "persisted file corruption") assert.equal(readFileSync(durable, "utf8"), corrupted);
  if (failure === "rollback backup corruption") {
    assert.equal(readFileSync(durable, "utf8"), appliedDurable);
    assert.notEqual(appliedDurable, corrupted);
  }
  for (const { path, expectedHash } of manifest.files) {
    const content = readFileSync(join(manifestPath, "..", "files", path), "utf8");
    if (failure === "rollback backup corruption" && path === "MEMORY.md") assert.equal(content, corrupted);
    else assert.equal(memoryHash(content), expectedHash);
  }
  if (failure === "late resurfaced Memory") assert.match(readFileSync(join(source.root, extra), "utf8"), /Keep project routing deterministic/);
});

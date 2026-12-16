import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { zstdCompressSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { SessionRepository } from "../lib/sessions.ts";
import { matchingSessionPaths } from "../lib/session-tree.ts";

const roots = [];

function sessionRoot() {
  const root = mkdtempSync(join(tmpdir(), "codex-sessions-test-"));
  roots.push(root);
  return root;
}

function writeSession(root, relativePath, records) {
  const path = join(root, relativePath);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
}

afterEach(() => {
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});

test("catalogs JSONL sessions from metadata without treating other files as sessions", async () => {
  const root = sessionRoot();
  writeSession(root, "2026/08/24/rollout-one.jsonl", [
    { timestamp: "2026-08-24T10:00:00.000Z", type: "session_meta", payload: { id: "session-one", cwd: "/work/alpha", source: "vscode", originator: "codex" } },
    { timestamp: "2026-08-24T10:01:00.000Z", type: "event_msg", payload: { type: "user_message", message: "Build alpha" } },
  ]);
  writeSession(root, "2026/08/23/rollout-two.jsonl", [
    { timestamp: "2026-08-23T09:00:00.000Z", type: "session_meta", payload: { id: "session-two", cwd: "/work/beta", source: "cli" } },
  ]);
  writeFileSync(join(root, "ignored.txt"), "not a session");

  const catalog = await new SessionRepository(root).catalog();

  assert.equal(catalog.totals.sessions, 2);
  assert.equal(catalog.totals.projects, 2);
  assert.equal(catalog.totals.activeDays, 2);
  assert.deepEqual(catalog.sessions.map((session) => session.id), ["session-one", "session-two"]);
  assert.deepEqual(catalog.topProjects.map((project) => project.project), ["alpha", "beta"]);
  assert.deepEqual(catalog.months, [{ month: "2026-08", sessions: 2, bytes: catalog.totals.bytes }]);
});

test("reuses the session catalog until an explicit refresh", async () => {
  const root = sessionRoot();
  writeSession(root, "2026/08/first.jsonl", [
    { type: "session_meta", payload: { id: "first", cwd: "/work/alpha" } },
  ]);
  const repository = new SessionRepository(root);

  const first = await repository.catalog();
  writeSession(root, "2026/08/second.jsonl", [
    { type: "session_meta", payload: { id: "second", cwd: "/work/beta" } },
  ]);
  const cached = await new SessionRepository(root).catalog();
  const refreshed = await repository.catalog({ refresh: true });

  assert.strictEqual(cached, first);
  assert.deepEqual(cached.sessions.map((session) => session.id), ["first"]);
  assert.deepEqual(refreshed.sessions.map((session) => session.id).sort(), ["first", "second"]);
  assert.ok(refreshed.indexedAt >= first.indexedAt);
});

test("large session headers preserve identity and date, unresolved headers mark both fallbacks", async () => {
  const root = sessionRoot(), timestamp = "2026-03-01T10:00:00Z";
  const header = { timestamp, type: "session_meta", payload: { id: "real-id", cwd: "/work/app", base_instructions: { text: "x".repeat(132_000) } } };
  writeSession(root, "rollout-one.jsonl", [header]);
  const alternate = { ...header, payload: { ...header.payload, id: undefined, session_id: "real-id" } };
  writeFileSync(join(root, "rollout-two.jsonl.zst"), zstdCompressSync(Buffer.from(JSON.stringify(alternate) + "\n")));
  writeSession(root, "too-large.jsonl", [{ ...header, payload: { ...header.payload, padding: "y".repeat(2 * 1024 * 1024) } }]);
  writeSession(root, "legacy.jsonl", [{ type: "event_msg", payload: { type: "user_message", message: "legacy" } }]);
  const { sessions } = await new SessionRepository(root).catalog();
  const rollouts = sessions.filter(file => file.path.startsWith("rollout-"));
  assert.equal(rollouts.length, 2);
  for (const file of rollouts) {
    assert.equal(file.id, "real-id");
    assert.equal(file.startedAt, Date.parse(timestamp));
    assert.equal(file.project, "app");
    assert.ok(!file.incompleteMetadata && !file.estimatedStart);
  }
  const unresolved = sessions.find(file => file.path === "too-large.jsonl");
  assert.ok(unresolved.incompleteMetadata && unresolved.estimatedStart);
  const legacy = sessions.find(file => file.path === "legacy.jsonl");
  assert.ok(!legacy.incompleteMetadata && legacy.estimatedStart);
});

test("month filtering and active days follow the local calendar at midnight", async () => {
  const previous = process.env.TZ;
  process.env.TZ = "Europe/Berlin";
  try {
    const root = sessionRoot();
    for (const [id, timestamp] of [["early", "2026-03-31T22:30:00Z"], ["late", "2026-04-01T12:30:00Z"]]) {
      writeSession(root, id + ".jsonl", [{ type: "session_meta", timestamp, payload: { id } }]);
    }
    const catalog = await new SessionRepository(root).catalog();
    assert.deepEqual(catalog.months.map(row => row.month), ["2026-04"]);
    assert.equal(catalog.totals.activeDays, 1);
    assert.equal(matchingSessionPaths(catalog.sessions, { month: "2026-04" }).size, 2);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("classifies user, Codex, automation, and legacy session provenance", async () => {
  const root = sessionRoot();
  writeSession(root, "2026/08/user.jsonl", [
    { type: "session_meta", payload: { id: "user", thread_source: "user", source: "vscode" } },
  ]);
  writeSession(root, "2026/08/codex.jsonl", [
    { type: "session_meta", payload: { id: "codex", thread_source: "subagent", parent_thread_id: "user", source: { subagent: { thread_spawn: {} } } } },
  ]);
  writeSession(root, "2026/08/automation.jsonl", [
    { type: "session_meta", payload: { id: "automation", thread_source: "pull_request_fix_automation", source: "vscode" } },
  ]);
  writeSession(root, "2026/08/legacy-codex.jsonl", [
    { type: "session_meta", payload: { id: "legacy-codex", parent_thread_id: "user", source: { subagent: { thread_spawn: {} } } } },
  ]);
  writeSession(root, "2026/08/unknown.jsonl", [
    { type: "session_meta", payload: { id: "unknown", source: "vscode" } },
  ]);

  const sessions = (await new SessionRepository(root).catalog()).sessions;
  const provenance = Object.fromEntries(sessions.map((session) => [session.id, [session.provenance, session.parentThreadId]]));

  assert.deepEqual(provenance, {
    user: ["user", ""],
    codex: ["codex", "user"],
    automation: ["automation", ""],
    "legacy-codex": ["codex", "user"],
    unknown: ["unknown", ""],
  });
});

test("reads the human conversation and tool activity from a session", async () => {
  const root = sessionRoot();
  writeSession(root, "2026/08/24/session.jsonl", [
    { timestamp: "2026-08-24T10:00:00.000Z", type: "session_meta", payload: { id: "session-one", cwd: "/work/alpha" } },
    { timestamp: "2026-08-24T10:00:01.000Z", type: "turn_context", payload: { model: "gpt-test", effort: "high" } },
    { timestamp: "2026-08-24T10:00:02.000Z", type: "event_msg", payload: { type: "user_message", message: "Build a session explorer" } },
    { timestamp: "2026-08-24T10:00:03.000Z", type: "event_msg", payload: { type: "agent_message", phase: "commentary", message: "Inspecting the files." } },
    { timestamp: "2026-08-24T10:00:04.000Z", type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: "{\"cmd\":\"pwd\"}" } },
    { timestamp: "2026-08-24T10:00:05.000Z", type: "event_msg", payload: { type: "agent_message", phase: "final_answer", message: "Done." } },
    { timestamp: "2026-08-24T10:00:06.000Z", type: "event_msg", payload: { type: "task_complete" } },
  ]);

  const detail = await new SessionRepository(root).read("2026/08/24/session.jsonl");

  assert.equal(detail.id, "session-one");
  assert.equal(detail.title, "Build a session explorer");
  assert.equal(detail.model, "gpt-test");
  assert.equal(detail.effort, "high");
  assert.equal(detail.metrics.userMessages, 1);
  assert.equal(detail.metrics.assistantMessages, 2);
  assert.equal(detail.metrics.toolCalls, 1);
  assert.equal(detail.metrics.events, 7);
  assert.equal(detail.truncated, false);
  assert.deepEqual(detail.entries.map((entry) => [entry.kind, entry.text ?? entry.name]), [
    ["user", "Build a session explorer"],
    ["assistant", "Inspecting the files."],
    ["tool", "exec_command"],
    ["assistant", "Done."],
  ]);
});

test("reads and streams current response messages without injected context", async () => {
  const root = sessionRoot();
  const path = "2026/09/current.jsonl";
  writeSession(root, path, [
    { type: "session_meta", payload: { id: "current", cwd: "/work/alpha" } },
    { type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "Developer instructions" }] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Injected workspace instructions" }], internal_chat_message_metadata_passthrough: { content_item_kinds: ["agents_md.instructions"] } } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Current needle prompt" }, { type: "input_text", text: "Injected environment" }, { type: "input_text", text: "Keep this second paragraph." }], internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text", "environments.environment_context", "user.text"] } } },
    { type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "Current needle answer" }] } },
    { type: "response_item", payload: { type: "function_call", name: "inspect", arguments: "{}" } },
    { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Finished." }, { type: "encrypted_content", encrypted_content: "not-readable" }] } },
    { type: "event_msg", payload: { type: "user_message", message: "A legacy follow-up" } },
  ]);
  const repository = new SessionRepository(root);
  const streamed = [];

  const preview = await repository.read(path);
  const complete = await repository.scanFull(path, update => { if (update.type === "entry") streamed.push(update.entry); });

  assert.equal(preview.title, "Current needle prompt Keep this second paragraph.");
  assert.equal(preview.metrics.userMessages, 2);
  assert.equal(preview.metrics.assistantMessages, 2);
  assert.equal(preview.metrics.toolCalls, 1);
  assert.deepEqual(preview.entries.map(entry => [entry.kind, entry.text ?? entry.name, entry.phase]), [
    ["user", "Current needle prompt\n\nKeep this second paragraph.", undefined],
    ["assistant", "Current needle answer", "commentary"],
    ["tool", "inspect", undefined],
    ["assistant", "Finished.", "final_answer"],
    ["user", "A legacy follow-up", undefined],
  ]);
  assert.deepEqual(complete.entries, preview.entries);
  assert.deepEqual(streamed, complete.entries);
  assert.deepEqual(complete.metrics, preview.metrics);

  const results = await repository.search("Current needle answer");
  assert.equal(results[0].matches[0].kind, "assistant");
  assert.equal(results[0].matches[0].excerpt, "Current needle answer");
  const contextMatches = await repository.search("Injected environment");
  assert.equal(contextMatches[0].matches[0].kind, "raw");
  assert.match(contextMatches[0].matches[0].excerpt, /Injected environment/);
});

test("collapses mirrored legacy and response messages without dropping repeated prompts", async () => {
  const root = sessionRoot();
  const path = "2026/09/mixed.jsonl";
  const response = (role, text, phase) => ({ type: "response_item", payload: { type: "message", role, phase, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } });
  const legacy = (role, message) => ({ type: "event_msg", payload: { type: role === "user" ? "user_message" : "agent_message", message } });
  writeSession(root, path, [
    { type: "session_meta", payload: { id: "mixed" } },
    legacy("user", "Repeat this prompt"), response("user", "Repeat this prompt"),
    response("assistant", "Working.", "commentary"), legacy("assistant", "Working."),
    { type: "event_msg", payload: { type: "task_started" } },
    response("user", "Repeat this prompt"), legacy("user", "Repeat this prompt"),
    response("user", "Repeat this prompt"), response("user", "Repeat this prompt"),
    legacy("assistant", "Finished."), response("assistant", "Finished.", "final_answer"),
  ]);
  const repository = new SessionRepository(root);
  const streamed = [];

  const preview = await repository.read(path);
  const complete = await repository.scanFull(path, update => {
    if (update.type === "entry") streamed.push(JSON.parse(JSON.stringify(update.entry)));
  });

  assert.equal(preview.metrics.userMessages, 4);
  assert.equal(preview.metrics.assistantMessages, 2);
  assert.deepEqual(preview.entries.filter(entry => entry.kind === "assistant").map(entry => entry.phase), ["commentary", "final_answer"]);
  assert.deepEqual(complete.entries, preview.entries);
  assert.deepEqual(streamed, JSON.parse(JSON.stringify(complete.entries)));
});

test("searches session contents and rejects paths outside the session root", async () => {
  const root = sessionRoot();
  writeSession(root, "2026/08/match.jsonl", [
    { timestamp: "2026-08-24T10:00:00.000Z", type: "session_meta", payload: { id: "match", cwd: "/work/alpha" } },
    { timestamp: "2026-08-24T10:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "Needle phrase" } },
    { timestamp: "2026-08-24T10:00:02.000Z", type: "event_msg", payload: { type: "agent_message", message: "The needle phrase appears in an answer." } },
    { timestamp: "2026-08-24T10:00:03.000Z", type: "response_item", payload: { type: "function_call", name: "lookup", arguments: "{\"query\":\"needle phrase\"}" } },
  ]);
  writeSession(root, "2026/08/miss.jsonl", [
    { timestamp: "2026-08-23T10:00:00.000Z", type: "session_meta", payload: { id: "miss", cwd: "/work/beta" } },
  ]);
  const repository = new SessionRepository(root);

  const results = await repository.search("needle phrase");

  assert.deepEqual(results.map((session) => session.id), ["match"]);
  assert.deepEqual(results[0].matches, [
    { line: 2, kind: "user", excerpt: "Needle phrase" },
    { line: 3, kind: "assistant", excerpt: "The needle phrase appears in an answer." },
    { line: 4, kind: "tool", excerpt: "lookup {\"query\":\"needle phrase\"}" },
  ]);
  await assert.rejects(() => repository.read("../outside.jsonl"), { name: "SessionPathError" });
  await assert.rejects(() => repository.read("not-json.txt"), { name: "SessionPathError" });
});

test("keeps literal matches and message roles across read boundaries", async () => {
  const root = sessionRoot();
  writeSession(root, "2026/08/literal.jsonl", [
    { type: "session_meta", payload: { id: "literal", cwd: "/work/literal" } },
    { type: "event_msg", metadata: "x".repeat(90_000), payload: { type: "user_message", message: "Keep [needle]+ literal." } },
  ]);

  const results = await new SessionRepository(root).search("[needle]+");

  assert.deepEqual(results.map((session) => session.id), ["literal"]);
  assert.equal(results[0].matches[0].kind, "user");
  assert.equal(results[0].matches[0].excerpt, "Keep [needle]+ literal.");
});

test("plain search retains a bounded match across a byte boundary on a multi-megabyte line", async () => {
  const root = sessionRoot();
  const header = JSON.stringify({ type: "session_meta", payload: { id: "large" } }) + "\n";
  writeFileSync(join(root, "large.jsonl"), header + "x".repeat(4 * 1024 * 1024 - header.length - 4) + "needle 🦊" + "z".repeat(500_000));
  const [result] = await new SessionRepository(root).search("needle 🦊");
  assert.equal(result.matches[0].line, 2);
  assert.match(result.matches[0].excerpt, /needle 🦊/);
  assert.ok(result.matches[0].excerpt.length < 300);
});

test("search aborts before launch and while the child process is running", async () => {
  const repository = new SessionRepository(sessionRoot());
  await assert.rejects(repository.search("needle", { signal: AbortSignal.abort() }), { name: "AbortError" });
  const controller = new AbortController();
  const pending = repository.search("needle", { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

for (const format of ["plain", "compressed", "mixed"]) test(`ranks all ${format} matches before limiting excerpts to the newest 100`, async () => {
  const root = sessionRoot();
  const expected = [];
  for (let index = 0; index <= 100; index++) {
    const id = String(index).padStart(3, "0");
    const compressed = format === "compressed" || (format === "mixed" && index % 2 === 1);
    const path = id + (compressed ? ".jsonl.zst" : ".jsonl");
    const minute = index === 0 ? 101 : format === "mixed" ? Math.ceil(index / 2) : index;
    const timestamp = new Date(Date.UTC(2026, 7, 1, 0, minute)).toISOString();
    const content = JSON.stringify({ timestamp, type: "session_meta", payload: { id } }) + "\n"
      + (JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Broad needle" } }) + "\n").repeat(4);
    writeFileSync(join(root, path), compressed ? zstdCompressSync(content) : content);
    if (format === "mixed" && index === 0) writeFileSync(join(root, path + ".zst"), zstdCompressSync(content));
    expected.push({ path, minute });
  }
  const results = await new SessionRepository(root).search("broad needle");
  const ordered = expected.sort((a, b) => b.minute - a.minute || a.path.localeCompare(b.path));
  assert.deepEqual(results.map(r => r.path), ordered.slice(0, 100).map(r => r.path));
  assert.ok(results.every(result => result.matches.length === 3));
});

test("reads raw JSONL content in bounded byte pages", async () => {
  const root = sessionRoot();
  writeSession(root, "2026/08/raw.jsonl", [
    { timestamp: "2026-08-24T10:00:00.000Z", type: "session_meta", payload: { id: "raw" } },
    { timestamp: "2026-08-24T10:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "Raw page content" } },
  ]);
  const repository = new SessionRepository(root);

  const first = await repository.rawPage("2026/08/raw.jsonl", { offset: 0, byteLimit: 80 });
  const second = await repository.rawPage("2026/08/raw.jsonl", { offset: first.nextOffset, byteLimit: 80 });

  assert.equal(first.offset, 0);
  assert.equal(first.bytes, 80);
  assert.equal(first.previousOffset, null);
  assert.equal(first.nextOffset, 80);
  assert.match(first.text, /^\{"timestamp":"2026-08-24T10:00:00\.000Z"/);
  assert.equal(first.endsMidLine, true);
  assert.equal(second.offset, 80);
  assert.equal(second.previousOffset, 0);
  assert.ok(second.text.length > 0);
  assert.equal(Buffer.byteLength(first.text) + Buffer.byteLength(second.text) <= second.fileSize, true);
});

test("raw byte pages do not split UTF-8 characters", async () => {
  const root = sessionRoot();
  const relativePath = "2026/08/unicode.jsonl";
  const path = join(root, relativePath);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${"a".repeat(63)}😀${"b".repeat(80)}`);
  const repository = new SessionRepository(root);

  const first = await repository.rawPage(relativePath, { byteLimit: 64 });
  const second = await repository.rawPage(relativePath, { offset: first.nextOffset, byteLimit: 64 });

  assert.equal(first.bytes, 63);
  assert.equal(first.text, "a".repeat(63));
  assert.equal(second.offset, 63);
  assert.match(second.text, /^😀b+/);
  assert.equal(`${first.text}${second.text}`.includes("�"), false);
});

test("streams the complete transcript beyond the preview limit", async () => {
  const root = sessionRoot();
  const relativePath = "2026/08/large.jsonl";
  const path = join(root, relativePath);
  mkdirSync(join(path, ".."), { recursive: true });
  const records = [
    { timestamp: "2026-08-24T10:00:00.000Z", type: "session_meta", payload: { id: "large", cwd: "/work/large" } },
    { timestamp: "2026-08-24T10:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "Before the large record" } },
    { timestamp: "2026-08-24T10:00:02.000Z", type: "response_item", payload: { type: "custom_tool_call_output", output: "x".repeat(33 * 1024 * 1024) } },
    { timestamp: "2026-08-24T10:00:03.000Z", type: "event_msg", payload: { type: "agent_message", phase: "final_answer", message: "After the preview limit" } },
  ];
  writeFileSync(path, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  const repository = new SessionRepository(root);
  const updates = [];

  const preview = await repository.read(relativePath);
  const complete = await repository.scanFull(relativePath, (update) => updates.push(update));

  assert.equal(preview.entries.some((entry) => entry.text === "After the preview limit"), false);
  assert.equal(preview.truncation.scanLimitReached, true);
  assert.equal(complete.entries.some((entry) => entry.text === "After the preview limit"), true);
  assert.equal(complete.metrics.scannedBytes, complete.size);
  assert.equal(complete.truncation.scanLimitReached, false);
  assert.equal(complete.truncation.oversizedRecords, 1);
  assert.equal(complete.truncation.entryLimitReached, false);
  assert.ok(updates.some((update) => update.type === "progress"));
  assert.ok(updates.some((update) => update.type === "entry" && update.entry.text === "After the preview limit"));
});

test("full scans continue past the preview entry limit even for small files", async () => {
  const root = sessionRoot();
  const path = "2026/08/many-entries.jsonl";
  writeSession(root, path, [
    { timestamp: "2026-08-24T10:00:00.000Z", type: "session_meta", payload: { id: "many-entries", cwd: "/work/alpha" } },
    ...Array.from({ length: 1_502 }, (_, index) => ({
      timestamp: "2026-08-24T10:00:01.000Z",
      type: "event_msg",
      payload: { type: "user_message", message: `Message ${index + 1}` },
    })),
  ]);
  const repository = new SessionRepository(root);

  const preview = await repository.read(path);
  assert.equal(preview.truncation.scanLimitReached, false);
  assert.equal(preview.truncation.entryLimitReached, true);
  assert.equal(preview.entries.length, 1_500);

  const complete = await repository.scanFull(path);
  assert.equal(complete.truncation.entryLimitReached, false);
  assert.equal(complete.entries.length, 1_502);
});


test("compressed sessions share catalog, transcript, search and decoded raw paging without duplicate plain copies", async () => {
  const root = sessionRoot(), path = "2026/10/compressed.jsonl.zst";
  const rows = [
    { timestamp: "2026-10-01T00:00:00Z", type: "session_meta", payload: { id: "compressed", cwd: "/work/compressed", thread_source: "subagent", parent_thread_id: "parent" } },
    { timestamp: "2026-10-01T00:00:01Z", type: "event_msg", payload: { type: "user_message", message: "Compressed needle 😀 " + "x".repeat(200) } },
    { timestamp: "2026-10-01T00:00:02Z", type: "event_msg", payload: { type: "agent_message", message: "Compressed answer" } },
  ];
  writeSession(root, path, rows);
  const content = readFileSync(join(root, path));
  writeFileSync(join(root, path), zstdCompressSync(content));
  writeSession(root, "copy.jsonl", [{ type: "session_meta", payload: { id: "plain" } }]);
  writeFileSync(join(root, "copy.jsonl.zst"), zstdCompressSync(Buffer.from(JSON.stringify(rows[0]))));
  const repository = new SessionRepository(root);
  const catalog = await repository.catalog();
  assert.deepEqual(catalog.sessions.map(s => s.id).sort(), ["compressed", "plain"]);
  assert.equal(catalog.sessions.find(s => s.id === "compressed").parentThreadId, "parent");
  assert.equal(catalog.sessions.find(s => s.id === "compressed").project, "compressed");
  const preview = await repository.read(path), complete = await repository.scanFull(path);
  assert.deepEqual(complete.entries, preview.entries);
  assert.equal(complete.metrics.scannedBytes, content.length);
  assert.equal(complete.truncation.scanLimitReached, false);
  assert.equal((await repository.search("Compressed needle"))[0].path, path);
  assert.equal((await repository.search("Compressed needle"))[0].matches[0].kind, "user");
  let actual = "", offset = 0;
  do {
    const page = await repository.rawPage(path, { offset, byteLimit: 64 });
    assert.equal(page.fileSize, content.length);
    assert.ok(page.bytes <= 64);
    actual += page.text;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(actual, content.toString());
  const empty = await repository.rawPage(path, { offset: content.length + 100 });
  assert.equal(empty.offset, content.length);
  assert.equal(empty.text, "");
  await assert.rejects(repository.read(path, AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(repository.scanFull(path, undefined, AbortSignal.abort()), { name: "AbortError" });
});

test("compressed preview limits apply to decoded bytes and full scans continue to the last record", async () => {
  const root = sessionRoot(), path = "large.jsonl.zst";
  const content = Buffer.from([
    JSON.stringify({ type: "session_meta", payload: { id: "large" } }),
    JSON.stringify({ type: "response_item", payload: { output: randomBytes(17 * 1024 * 1024).toString("hex") } }),
    JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "After compressed preview" } }),
  ].join("\n") + "\n");
  writeFileSync(join(root, path), zstdCompressSync(content));
  const repository = new SessionRepository(root), preview = await repository.read(path);
  assert.equal(preview.truncation.scanLimitReached, true);
  assert.equal(preview.entries.length, 0);
  const full = await repository.scanFull(path);
  assert.equal(full.entries[0].text, "After compressed preview");
  assert.equal(full.metrics.scannedBytes, content.length);
  assert.equal(full.truncation.scanLimitReached, false);
  assert.equal((await repository.search("After compressed preview"))[0].path, path);
  writeFileSync(join(root, "malformed.jsonl.zst"), zstdCompressSync(Buffer.from("not-json " + "x".repeat(3 * 1024 * 1024) + " oversized needle\n")));
  assert.equal((await repository.search("oversized needle"))[0].path, "malformed.jsonl.zst");
  writeFileSync(join(root, "corrupt.jsonl.zst"), "not zstd");
  await assert.rejects(repository.read("corrupt.jsonl.zst"));
});

test("cached session headers retain paths relative to each configured root", async () => {
  const root = sessionRoot();
  writeSession(root, "nested/session.jsonl", [{ timestamp: "2026-09-01T00:00:00Z", type: "session_meta", payload: { id: "same", cwd: "/fixture" } }]);
  assert.equal((await new SessionRepository(root).catalog({ refresh: true })).sessions[0].path, "nested/session.jsonl");
  assert.equal((await new SessionRepository(join(root, "nested")).catalog({ refresh: true })).sessions[0].path, "session.jsonl");
});

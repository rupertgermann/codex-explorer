import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { zstdCompressSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readUsageData as readTelemetry } from "../lib/usage-repository.ts";
import { analyzeQuota, buildUsageReport, csvText, dimensionKey, emptyTokens, fitRange, perHour, quotaAt, sessionUsageBuckets, usageBuckets, zoomRange } from "../lib/usage-report.ts";

// Every accounting fixture also exercises date changes and warm evidence replay.
async function readUsageData(since, until, options) {
  const first = await readTelemetry(since, until, options);
  await readTelemetry(since - 100, until + 100, options);
  const warm = await readTelemetry(since, until, options);
  assert.deepEqual({ ...warm, generatedAt: 0 }, { ...first, generatedAt: 0 });
  return first;
}

const epoch = Date.parse("2026-09-04T00:00:00Z") / 1000;
const at = seconds => new Date((epoch + seconds) * 1000).toISOString();
const record = (t, type, payload) => ({ timestamp: at(t), type, payload });
const event = (t, type, rest = {}) => record(t, "event_msg", { type, ...rest });
const count = (t, total, cached = 0) => event(t, "token_count", { info: { total_token_usage: { input_tokens: total - 10, output_tokens: 10, cached_input_tokens: cached, total_tokens: total } } });
const context = (t, turn, model, effort) => record(t, "turn_context", { turn_id: turn, model, effort });
const settings = (t, id, tier, extra = {}) => event(t, "thread_settings_applied", { thread_id: id, thread_settings: { service_tier: tier, ...extra } });

test("report scans live and archived files, preserves turn attribution and filters actual speed/effort usage", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-"));
  const write = (dir, name, rows) => { mkdirSync(join(home, dir), { recursive: true }); writeFileSync(join(home, dir, name), rows.map(r => JSON.stringify(r)).join("\n") + "\n"); };
  try {
    writeFileSync(join(home, "session_index.jsonl"), JSON.stringify({ id: "main", thread_name: "Known title" }) + "\n");
    const main = [record(-100, "session_meta", { id: "main", cwd: "/work/project" }),
      settings(-90, "main", "default"), event(-80, "task_started", { turn_id: "turn" }), context(-79, "turn", "gpt-6-astra", "medium"),
      count(-20, 100, 50), count(10, 150, 70), count(11, 150, 70),
      // Announcing the next effort cannot relabel a response from the existing context.
      settings(20, "main", "priority", { model: "gpt-next", reasoning_effort: "max" }), count(22, 200, 90),
      context(25, "turn", "gpt-6-astra", "max"), count(30, 250, 110), event(40, "task_complete", { turn_id: "turn" }),
      event(3600, "task_started", { turn_id: "next" }), context(3601, "next", "future-model", "ultra"), count(3610, 300, 130), event(3700, "turn_aborted", { turn_id: "next" }),
      record(3701, "response_item", { text: "A private prompt must not enter the report" })];
    write("sessions", "main.jsonl", main);
    write("archived_sessions", "copy.jsonl", main); // Duplicate archive copy contributes neither tokens nor activity twice.
    write("archived_sessions", "old.jsonl", [record(0, "session_meta", { id: "old", cwd: "/work/legacy" }),
      event(50, "task_started", { turn_id: "old-turn" }), context(51, "old-turn", "legacy-model", "none"), count(100, 40), count(7200, 80)]);
    write("sessions", "restored.jsonl", [record(200, "session_meta", { id: "restored" }),
      event(200, "task_started", { turn_id: "restored-turn", started_at: epoch + 300 }), context(200, "restored-turn", "historic-model", "high"), count(200, 1000000),
      event(200, "task_complete", { turn_id: "restored-turn", started_at: epoch + 300, completed_at: epoch + 600 })]);
    const data = await readUsageData(epoch, epoch + 7200, { home, roots: [join(home, "sessions"), join(home, "archived_sessions")] });
    const report = buildUsageReport(data);
    assert.equal(report.summary.total_tokens, 240);
    assert.equal(report.sessions.length, 2);
    assert.equal(report.sessions.find(s => s.id === "main").title, "Known title");
    assert.equal(report.sessions.find(s => s.id === "main").activeSeconds, 140);
    assert.equal(report.sessions.find(s => s.id === "old").partial, true);
    assert.equal(buildUsageReport(data, { speed: "fast" }).summary.total_tokens, 150);
    assert.equal(buildUsageReport(data, { speed: "normal" }).summary.total_tokens, 50);
    assert.equal(buildUsageReport(data, { speed: "unknown" }).summary.total_tokens, 40);
    assert.equal(buildUsageReport(data, { effort: "medium" }).summary.total_tokens, 100);
    assert.equal(buildUsageReport(data, { model: "future-model", effort: "ultra", speed: "fast" }).summary.total_tokens, 50);
    for (const buckets of [report.hourly, report.sixHourly, report.daily]) {
      assert.equal(buckets.reduce((n, b) => n + b.total_tokens, 0), 240);
      for (const b of buckets) assert.equal(Object.values(b.series).reduce((n, value) => n + value, 0), b.total_tokens);
    }
    assert.equal(data.coverage.duplicateEvents, 4);
    assert.equal(data.coverage.undatedUsage, 1);
    assert.ok(data.intervals.some(i => i.sessionId === "restored" && i.partial));
    assert.ok(!JSON.stringify(data).includes("private prompt"));
    assert.ok(data.events.every(e => e.line > 1));
    const cancelled = AbortSignal.abort();
    await assert.rejects(readUsageData(epoch, epoch + 7200, { home, roots: [join(home, "sessions")], signal: cancelled }), { name: "AbortError" });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("forked sessions baseline inherited counters, ignore embedded identity and count resets once", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-fork-"));
  try {
    const rows = [record(200, "session_meta", { id: "child", forked_from_id: "parent", source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } } }),
      event(0, "task_started", { turn_id: "inherited", started_at: epoch }), context(1, "inherited", "parent-model", "high"), count(10, 100),
      record(200, "session_meta", { id: "parent" }), settings(250, "parent", "priority"),
      event(300, "task_started", { turn_id: "own", started_at: epoch + 300 }), context(301, "own", "child-model", "minimal"), count(310, 130), count(311, 130), count(320, 25),
      event(330, "task_completed", { turn_id: "own" })];
    writeFileSync(join(home, "child.jsonl"), rows.map(r => JSON.stringify(r)).join("\n"));
    const data = await readUsageData(epoch, epoch + 1000, { home, roots: [home] });
    const report = buildUsageReport(data);
    assert.equal(report.summary.total_tokens, 55);
    assert.equal(report.summary.rootTokens, 0);
    assert.equal(report.summary.subagentTokens, 55);
    assert.equal(report.summary.activeSeconds, 30);
    assert.equal(report.sessions[0].id, "child");
    assert.equal(report.sessions[0].parent, "parent");
    assert.equal(report.models[0].speed, "unknown");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("quota keeps buckets, gaps, resets and stale readings separate and excludes concurrency from attribution", () => {
  const dims = { model: "any-model", effort: "ultra", speed: "fast" };
  const point = (t, usedPercent, resetsAt = 10000, extra = {}) => ({ ...dims, t, usedPercent, resetsAt, sessionId: "a", limitId: "codex", windowMinutes: 10080, source: "source", line: t + 1, reliable: true, ...extra });
  const own = { ...dims, sessionId: "a", start: 0, end: 2000, partial: false };
  const data = { intervals: [own], snapshots: [point(0, 10), point(200, 11, 10001), point(400, 10), point(600, 11), point(800, 12), point(900, 0, 20000), point(1500, 1, 20000), point(1600, 99, 20000, { limitId: "spark" }), point(1700, 90, 20000, { reliable: false })] };
  const report = analyzeQuota(data, "codex/10080");
  assert.equal(report.observedPp, 3);
  assert.equal(report.windows.reduce((n, w) => n + w.observedPp, 0), 3);
  assert.deepEqual(report.series.map(s => s.points), [[[0, 90], [200, 89]], [[600, 89], [800, 88]], [[900, 100]], [[1500, 99]]]);
  assert.equal(quotaAt(report.series, 300), null);
  assert.equal(quotaAt(report.series, 850), null);
  assert.equal(quotaAt(report.series, 1501), null);
  assert.equal(quotaAt(report.series, 100).remaining, 90);
  const isolated = { intervals: [own], snapshots: [0, 200, 400, 600].map(t => point(t, 10)) };
  const comparison = analyzeQuota(isolated, "codex/10080").comparison[0];
  assert.equal(comparison.speed, "fast");
  assert.equal(comparison.ppPerHour, 0);
  assert.equal(analyzeQuota(isolated, "codex/10080", 15).comparison.length, 0);
  assert.equal(analyzeQuota({ ...isolated, intervals: [own, { ...own, sessionId: "other", model: "other-model", start: 100, end: 500 }] }, "codex/10080").comparison.length, 0);
  assert.equal(analyzeQuota({ ...isolated, intervals: [{ ...own, partial: true }] }, "codex/10080").comparison.length, 0);
});

test("time selection, DST days, empty reports and CSV preserve observable values", () => {
  assert.deepEqual(zoomRange([0, 86400], .5, 0, 86400), [21600, 64800]);
  assert.deepEqual(fitRange(-100, 3500, 0, 7200), [0, 3600]);
  assert.throws(() => fitRange(100, 99, 0, 7200));
  const data = { since: 0, until: 7200, events: [], intervals: [], sessions: [], snapshots: [] };
  assert.equal(buildUsageReport(data).summary.total_tokens, 0);
  assert.equal(analyzeQuota(data, "codex/10080").series.length, 0);
  const csv = csvText([{ title: '=HYPERLINK("bad")', tokens: 42, speed: "unknown", note: "line\nnext" }]);
  assert.ok(csv.startsWith("\uFEFF"));
  assert.ok(csv.includes('"\'=HYPERLINK(""bad"")";"42";"unknown";"line\nnext"'));
  const savedTZ = process.env.TZ;
  process.env.TZ = "Europe/Berlin";
  try {
    const since = Date.parse("2026-10-25T00:00:00+02:00") / 1000, until = Date.parse("2026-10-26T00:00:00+01:00") / 1000;
    const dims = { model: "test", effort: "none", speed: "normal" };
    const usage = { ...emptyTokens(), input_tokens: 9, output_tokens: 1, total_tokens: 10 };
    const report = buildUsageReport({ ...data, since, until, sessions: [{ id: "a" }], events: [{ ...dims, sessionId: "a", t: until - 1, usage }] });
    assert.equal(report.daily.length, 1);
    assert.equal(report.daily[0].end - report.daily[0].start, 25 * 3600);
    assert.equal(report.hourly.length, 25);
    assert.equal(report.daily[0].series[dimensionKey(dims)], 10);
  } finally { if (savedTZ === undefined) delete process.env.TZ; else process.env.TZ = savedTZ; }
});


test("usage counts compressed live and archived sessions once, preferring plain and then active copies", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-zstd-"));
  const write = (root, path, id, total) => {
    mkdirSync(join(home, root), { recursive: true });
    const content = Buffer.from([record(0, "session_meta", { id }), context(1, "turn", "model", "high"), count(10, total), count(11, total)].map(r => JSON.stringify(r)).join("\n"));
    writeFileSync(join(home, root, path), path.endsWith(".zst") ? zstdCompressSync(content) : content);
  };
  try {
    write("sessions/2026/09/04", "copy.jsonl", "main", 100);
    write("sessions/2026/09/04", "copy.jsonl.zst", "main", 9999);
    write("archived_sessions", "copy.jsonl.zst", "main", 9999);
    write("sessions", "compressed.jsonl.zst", "child", 50);
    write("archived_sessions", "compressed.jsonl.zst", "archived", 40);
    const data = await readUsageData(epoch, epoch + 100, { home });
    assert.equal(buildUsageReport(data).summary.total_tokens, 190);
    assert.equal(data.events.length, 3);
    assert.equal(data.sessions.length, 3);
    assert.equal(data.coverage.invalidUsage, 0);
    await assert.rejects(readUsageData(epoch, epoch + 100, { home, signal: AbortSignal.abort() }), { name: "AbortError" });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a copied session with no reliable header time is scanned for historical usage", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-estimated-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const rows = [{ type: "session_meta", payload: { id: "history", base_instructions: { text: "x".repeat(132000) } } },
    { ...count(1, 100), timestamp: "2001-01-01T00:00:10Z" }];
  writeFileSync(join(home, "copy.jsonl"), rows.map(r => JSON.stringify(r)).join("\n"));
  const start = Date.parse("2001-01-01T00:00:00Z") / 1000;
  const data = await readUsageData(start, start + 60, { home, roots: [home] });
  assert.equal(buildUsageReport(data).summary.total_tokens, 100);
  assert.equal(data.coverage.scanned, 1);
});

test("invalid absolute counters and impossible increments never replace a valid baseline", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-invalid-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const invalid = count(2, 200);
  invalid.payload.info.total_token_usage.total_tokens = 1000;
  const rows = [record(0, "session_meta", { id: "test" }), count(1, 100, 50), invalid,
    count(3, 300, 75), event(3.1, "token_count", { info: { total_token_usage: { unrecognized: 10 } } }),
    count(3.2, 350, -1), count(4, 400, 0), count(5, 500, 100)];
  writeFileSync(join(home, "test.jsonl"), rows.map(r => JSON.stringify(r)).join("\n"));
  const data = await readUsageData(epoch, epoch + 10, { home, roots: [home] });
  assert.deepEqual(data.events.map(e => e.usage.total_tokens), [100, 200, 200]);
  assert.equal(buildUsageReport(data).summary.cached_input_tokens, 100);
  assert.equal(data.coverage.invalidUsage, 4);
});

test("equal increments with tied timestamps retain their occurrence count across partial copies", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-tied-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const rows = [record(0, "session_meta", { id: "same" }), count(1, 100), count(1, 200), count(1, 300), count(1, 400)];
  for (const [file, length] of [["a", 3], ["b", 5], ["c", 4]]) {
    writeFileSync(join(home, file + ".jsonl"), rows.slice(0, length).map(r => JSON.stringify(r)).join("\n"));
  }
  const data = await readUsageData(epoch, epoch + 10, { home, roots: [home] });
  assert.equal(buildUsageReport(data).summary.total_tokens, 400);
  assert.equal(data.events.length, 4);
  assert.equal(data.coverage.duplicateEvents, 5);
});

test("historical speed settings keep legacy ultrafast distinct and auto unknown across model changes", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-tiers-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const rows = [record(0, "session_meta", { id: "tiers" }),
    settings(1, "tiers", "ultrafast"), context(2, "legacy", "gpt-6.2-astra", "high"), count(3, 100),
    record(4, "turn_context", { turn_id: "new", model: "gpt-6.3-astra", reasoning_effort: "max", service_tier: "fast" }), count(5, 150),
    settings(6, "tiers", "auto"), count(7, 180)];
  writeFileSync(join(home, "tiers.jsonl"), rows.map(r => JSON.stringify(r)).join("\n"));
  const data = await readUsageData(epoch, epoch + 10, { home, roots: [home] });
  assert.equal(buildUsageReport(data, { speed: "ultrafast" }).summary.total_tokens, 100);
  assert.equal(buildUsageReport(data, { model: "gpt-6.3-astra", effort: "max", speed: "fast" }).summary.total_tokens, 50);
  assert.equal(buildUsageReport(data, { speed: "unknown" }).summary.total_tokens, 30);
});


test("a fork rejects an impossible last request but preserves its valid lifetime baseline", async t => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-fork-invalid-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [id, last] of [["overflow", { input_tokens: 890, output_tokens: 10 }], ["subset", { input_tokens: 50, output_tokens: 20 }]]) {
    const first = count(10, 100);
    first.payload.info.last_token_usage = last;
    const rows = [record(0, "session_meta", { id, forked_from_id: "parent" }),
      event(1, "task_started", { turn_id: "own" }), first, count(20, 110)];
    writeFileSync(join(home, id + ".jsonl"), rows.map(r => JSON.stringify(r)).join("\n"));
  }
  const data = await readUsageData(epoch, epoch + 100, { home, roots: [home] });
  assert.equal(data.coverage.invalidUsage, 2);
  assert.deepEqual(data.events.map(e => e.usage.total_tokens), [10, 10]);
});

test("the first snapshot of a compressed fork counts its last request rather than inherited lifetime usage", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-inherited-"));
  try {
    const first = count(10, 1000);
    first.payload.info.last_token_usage = { input_tokens: 90, output_tokens: 10, total_tokens: 100 };
    const parent = count(5, 900);
    parent.payload.info.last_token_usage = { input_tokens: 90, output_tokens: 10, total_tokens: 100 };
    writeFileSync(join(home, "parent.jsonl"), [record(0, "session_meta", { id: "parent" }), parent].map(r => JSON.stringify(r)).join("\n"));
    const rows = [record(0, "session_meta", { id: "child", forked_from_id: "parent" }),
      event(1, "task_started", { turn_id: "own" }), context(2, "own", "model", "high"), first, { ...first, timestamp: at(11) }, count(20, 1050)];
    writeFileSync(join(home, "child.jsonl.zst"), zstdCompressSync(Buffer.from(rows.map(r => JSON.stringify(r)).join("\n"))));
    const data = await readUsageData(epoch, epoch + 100, { home, roots: [home] });
    assert.deepEqual(data.events.filter(e => e.sessionId === "child").map(e => e.usage.total_tokens), [100, 50]);
    assert.equal(buildUsageReport(data).summary.total_tokens, 1050);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("quota activity stays correct across nonchronological cycles, touching boundaries and equal timestamps", () => {
  const dims = { model: "model", effort: "high", speed: "normal" };
  const interval = (sessionId, start, end) => ({ ...dims, sessionId, start, end, partial: false });
  const snapshot = (sessionId, t, usedPercent, resetsAt) => ({ ...dims, sessionId, t, usedPercent, resetsAt,
    limitId: "codex", windowMinutes: 10080, source: sessionId, line: t, reliable: true });
  const data = { events: [], intervals: [interval("b", 1000, 1500), interval("a", 100, 250),
    interval("touch-left", 0, 100), interval("touch-right", 200, 300)], snapshots: [
    snapshot("b", 1000, 10, 10000), snapshot("b", 1100, 11, 10000), snapshot("b", 1200, 12, 10000),
    snapshot("a", 100, 20, 20000), snapshot("a", 100, 20, 20000), snapshot("a", 150, 21, 20000), snapshot("a", 200, 22, 20000),
  ] };
  const before = [...data.intervals];
  const result = analyzeQuota(data, "codex/10080", 0);
  assert.deepEqual(result.selected.map(w => [w.sessionId, w.start, w.end, w.observedPp]), [["b", 1000, 1200, 2], ["a", 100, 200, 2]]);
  assert.ok(result.windows.some(w => w.category === "same_timestamp"));
  assert.deepEqual(data.intervals, before);
});

test("quota reset tolerance is anchored to the first reset and preserves tied input provenance", () => {
  const dims = { model: "model", effort: "high", speed: "normal" };
  const point = (t, usedPercent, resetOffset, source, line) => ({ ...dims, sessionId: "a", t, usedPercent,
    resetsAt: 10000 + resetOffset, limitId: "codex", windowMinutes: 300, source, line, reliable: true });
  const snapshots = [point(1000, 10, 60, "first", 7), point(100, 20, 120, "early", 11),
    point(1000, 12, 0, "second", 7), point(1100, 11, 60, "stale", 8),
    point(200, 22, 61, "early-end", 12), point(1200, 14, 0, "recovered", 9), point(1300, 15, 60, "last", 10)];
  const intervals = [{ ...dims, sessionId: "a", start: 0, end: 1500, partial: false }];
  const before = structuredClone({ snapshots, intervals });
  const windows = [
    { cycle: 1, start: 1000, end: 1000, category: "same_timestamp", sessionId: null, dimensions: null,
      startPercent: 10, endPercent: 12, observedPp: 2, firstSource: "first", firstLine: 7, lastSource: "second", lastLine: 7 },
    { cycle: 1, start: 1000, end: 1200, category: "stale_counter", sessionId: null, dimensions: null,
      startPercent: 12, endPercent: 14, observedPp: 2, firstSource: "second", firstLine: 7, lastSource: "recovered", lastLine: 9 },
    { cycle: 1, start: 1200, end: 1300, category: "isolated", sessionId: "a", dimensions: dims,
      startPercent: 14, endPercent: 15, observedPp: 1, firstSource: "recovered", firstLine: 9, lastSource: "last", lastLine: 10 },
    { cycle: 2, start: 100, end: 200, category: "isolated", sessionId: "a", dimensions: dims,
      startPercent: 20, endPercent: 22, observedPp: 2, firstSource: "early", firstLine: 11, lastSource: "early-end", lastLine: 12 },
  ];
  const result = analyzeQuota({ snapshots, intervals }, "codex/300", 1);
  assert.deepEqual(result, { snapshots, cycles: [
    { id: 1, start: 1000, end: 1300, reset: 10000, firstPercent: 10, highPercent: 15, stale: 1 },
    { id: 2, start: 100, end: 200, reset: 10061, firstPercent: 20, highPercent: 22, stale: 0 },
  ], series: [
    { cycle: 1, points: [[1000, 90], [1000, 88]] }, { cycle: 1, points: [[1200, 86], [1300, 85]] },
    { cycle: 2, points: [[100, 80], [200, 78]] },
  ], windows, selected: windows.slice(2), comparison: [{ ...dims, windows: 2, sessions: 1, seconds: 200,
    observedPp: 3, ppPerHour: 54, low: 18, high: 90 }], observedPp: 7 });
  assert.deepEqual({ snapshots, intervals }, before);
  assert.deepEqual(analyzeQuota({ snapshots, intervals }, "codex/300", 2).selected, []);
});

test("quota reset jitter preserves complete attribution output across excluded and selected windows", () => {
  const dims = { model: "model", effort: "high", speed: "normal", sessionId: "a" };
  const interval = { ...dims, start: 0, end: 1200, partial: false };
  const snapshots = Array.from({ length: 7 }, (_, i) => ({ ...dims, t: i * 200, usedPercent: i,
    resetsAt: 10000 + (i % 2 ? 0 : 60), limitId: "codex", windowMinutes: 300, source: `source-${i}`, line: i + 1, reliable: true }));
  const cases = [
    { intervals: [interval], snapshots },
    { intervals: [], snapshots },
    { intervals: [{ ...interval, partial: true }], snapshots },
    { intervals: [interval, { ...interval, sessionId: "other", start: 100, end: 500 }], snapshots },
    { intervals: [interval, { ...interval, model: "other", start: 100, end: 500 }], snapshots },
    { intervals: [{ ...interval, end: 50 }, { ...interval, start: 100 }], snapshots },
    { intervals: [interval], snapshots: snapshots.map((s, i) => ({ ...s, usedPercent: i === 3 ? 0 : i })) },
    { intervals: [interval], snapshots: snapshots.map(s => ({ ...s, usedPercent: 100 })) },
    { intervals: [interval], snapshots: snapshots.filter((_, i) => i !== 2) },
    { intervals: [interval], snapshots: snapshots.map((s, i) => i > 2 ? { ...s, speed: "fast", sessionId: "other" } : s) },
  ];
  for (const data of cases) {
    const fixedReset = data.snapshots.map(s => ({ ...s, resetsAt: 10000 }));
    for (const minimumMinutes of [0, 10, 30]) {
      const expected = analyzeQuota({ ...data, snapshots: fixedReset }, "codex/300", minimumMinutes);
      const actual = analyzeQuota(data, "codex/300", minimumMinutes);
      assert.deepEqual(actual, { ...expected, snapshots: data.snapshots });
      assert.equal(csvText(actual.windows), csvText(expected.windows));
      assert.equal(csvText(actual.comparison), csvText(expected.comparison));
    }
  }
});

const usageRecord = (t, responseId, usage, extra = {}) => record(t, "token_usage_record", { response_id: responseId, usage, ...extra });
const compacted = (responseId, t) => t === undefined ? { type: "compacted", payload: { compaction_response_id: responseId } } : record(t, "compacted", { compaction_response_id: responseId });

test("compaction requests use their own timestamp and model, count once, and do not change cumulative baselines", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-compact-"));
  try {
    const rows = [record(0, "session_meta", { id: "main" }), context(1, "turn", "normal-model", "high"), count(2, 100),
      usageRecord(3, "remote", { input_tokens: 300, output_tokens: 30, cached_input_tokens: 200 }, { model: "compact-model" }),
      compacted("remote", 4), compacted("remote", 5), usageRecord(6, "remote", { input_tokens: 999, output_tokens: 1 }),
      usageRecord(7, "unrelated", { input_tokens: 999, output_tokens: 1 }), count(8, 150),
      compacted("reverse"), usageRecord(9, "reverse", { input_tokens: 200, output_tokens: 20 }),
      usageRecord(99, "across-end", { input_tokens: 10, output_tokens: 2 }), compacted("across-end", 101),
      usageRecord(100, "outside", { input_tokens: 999, output_tokens: 1 }), compacted("outside", 101)];
    writeFileSync(join(home, "main.jsonl.zst"), zstdCompressSync(Buffer.from(rows.map(r => JSON.stringify(r)).join("\n"))));
    const data = await readUsageData(epoch, epoch + 100, { home, roots: [home] });
    const report = buildUsageReport(data);
    assert.equal(report.summary.total_tokens, 712);
    assert.equal(report.summary.cached_input_tokens, 200);
    assert.equal(buildUsageReport(data, { model: "compact-model" }).summary.total_tokens, 330);
    assert.equal(buildUsageReport(data, { model: "normal-model" }).summary.total_tokens, 382);
    assert.deepEqual(data.events.filter(e => e.responseId).map(e => [e.responseId, e.t - epoch]), [["remote", 3], ["reverse", 9], ["across-end", 99]]);
    assert.ok(data.events.every(e => e.source.endsWith(".zst") && e.line > 1));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("compaction usage already covered by counters is not added, including a first snapshot with thread totals", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-compact-counted-"));
  try {
    const u = (input_tokens, output_tokens) => ({ input_tokens, output_tokens, total_tokens: input_tokens + output_tokens });
    const token = (t, usage) => event(t, "token_count", { info: { total_token_usage: usage } });
    const rows = [record(0, "session_meta", { id: "main" }), token(1, u(100, 20)),
      usageRecord(2, "local", u(300, 30)), token(3, u(400, 50)), compacted("local", 4), token(5, u(450, 60))];
    writeFileSync(join(home, "main.jsonl"), rows.map(r => JSON.stringify(r)).join("\n"));
    const first = [record(0, "session_meta", { id: "first" }), usageRecord(1, "thread-total", u(300, 30), { thread_token_usage: u(400, 50) }), token(2, u(400, 50)), compacted("thread-total")];
    writeFileSync(join(home, "first.jsonl"), first.map(r => JSON.stringify(r)).join("\n"));
    const data = await readUsageData(epoch, epoch + 100, { home, roots: [home] });
    assert.equal(buildUsageReport(data).summary.total_tokens, 960);
    assert.equal(data.events.filter(e => e.responseId).length, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("compaction response IDs deduplicate timestamp-rewritten copies and retain the original reporting period", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-compact-copy-"));
  try {
    const write = (path, id, t) => writeFileSync(join(home, path), [record(0, "session_meta", { id }),
      usageRecord(t, "same-response", { input_tokens: 90, output_tokens: 10 }), compacted("same-response")].map(r => JSON.stringify(r)).join("\n"));
    write("a-copy.jsonl", "copy", 110); write("z-original.jsonl", "original", 10);
    const whole = await readUsageData(epoch, epoch + 200, { home, roots: [home] });
    assert.equal(buildUsageReport(whole).summary.total_tokens, 100);
    assert.equal(whole.events[0].sessionId, "original");
    const later = await readUsageData(epoch + 100, epoch + 200, { home, roots: [home] });
    assert.equal(buildUsageReport(later).summary.total_tokens, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("compaction markers above the transcript record cap are included structurally and can precede covered counters", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-big-compact-"));
  try {
    const marker = compacted("remote", 4);
    marker.payload.replacement_history = "x".repeat(3 * 1024 * 1024);
    const rows = [record(0, "session_meta", { id: "main" }), count(1, 100),
      usageRecord(2, "covered", { input_tokens: 50, output_tokens: 0 }), compacted("covered", 3), count(4, 150),
      usageRecord(5, "remote", { input_tokens: 30, output_tokens: 0 }), marker,
      record(7, "response_item", { type: "tool_output", nested: compacted("fake"), text: "x".repeat(3 * 1024 * 1024) }),
      usageRecord(8, "fake", { input_tokens: 999, output_tokens: 0 })];
    writeFileSync(join(home, "main.jsonl.zst"), zstdCompressSync(Buffer.from(rows.map(r => JSON.stringify(r)).join("\n"))));
    const data = await readUsageData(epoch, epoch + 100, { home, roots: [home] });
    assert.equal(buildUsageReport(data).summary.total_tokens, 180);
    assert.deepEqual(data.events.filter(e => e.responseId).map(e => e.responseId), ["remote"]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a foreign thread's exact carried counter is a baseline, including its inherited last request", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-guardian-"));
  try {
    const total = { input_tokens: 890, output_tokens: 10, total_tokens: 900 };
    const seed = count(1, 900); seed.payload.info.last_token_usage = { input_tokens: 90, output_tokens: 10, total_tokens: 100 };
    const rows = [record(0, "session_meta", { id: "guardian", parent_thread_id: "parent" }),
      record(0, "compacted", { latest_token_usage_record: { thread_id: "parent", thread_token_usage: total } }),
      seed, event(2, "task_started", { turn_id: "own" }), count(3, 950)];
    writeFileSync(join(home, "guardian.jsonl"), rows.map(r => JSON.stringify(r)).join("\n"));
    const data = await readUsageData(epoch, epoch + 100, { home, roots: [home] });
    assert.deepEqual(data.events.map(e => e.usage.total_tokens), [50]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a resumed file repeating the previous lifetime total at a new time adds no tokens", async t => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-resume-unchanged-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const write = (name, start, rows) => writeFileSync(join(home, name), [record(start, "session_meta", { id: "same" }), ...rows].map(r => JSON.stringify(r)).join("\n"));
  write("original.jsonl", 0, [count(10, 100)]);
  const repeated = count(20, 100);
  repeated.payload.info.last_token_usage = repeated.payload.info.total_token_usage;
  write("resumed.jsonl", 15, [repeated, count(30, 120)]);
  for (const start of [0, 15]) {
    const data = await readUsageData(epoch + start, epoch + 100, { home, roots: [home] });
    assert.equal(buildUsageReport(data).summary.total_tokens, start ? 20 : 120);
    assert.equal(data.events.some(event => event.t === epoch + 20), false);
  }
});

test("a restamped counter cannot hide new compaction usage when a session resumes", async t => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-resume-compact-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const write = (name, start, rows) => writeFileSync(join(home, name), [record(start, "session_meta", { id: "same" }), ...rows].map(r => JSON.stringify(r)).join("\n"));
  write("first.jsonl", 0, [count(10, 100)]);
  const repeated = count(20, 100);
  const usage = repeated.payload.info.total_token_usage;
  repeated.payload.info.last_token_usage = usage;
  write("resume.jsonl", 15, [usageRecord(16, "compact", usage), compacted("compact", 17), repeated, count(30, 130)]);
  for (const start of [0, 15]) {
    const data = await readUsageData(epoch + start, epoch + 100, { home, roots: [home] });
    assert.equal(buildUsageReport(data).summary.total_tokens, start ? 130 : 230);
    assert.equal(data.events.filter(event => event.responseId === "compact").length, 1);
  }
  // A later matching increment really covers this compaction.
  write("resume.jsonl", 15, [usageRecord(16, "compact", usage), compacted("compact", 17), repeated,
    event(30, "token_count", { info: { total_token_usage: { input_tokens: 180, output_tokens: 20 } } })]);
  const covered = await readUsageData(epoch, epoch + 100, { home, roots: [home] });
  assert.equal(buildUsageReport(covered).summary.total_tokens, 200);
  assert.ok(!covered.events.some(event => event.responseId));
});

test("resumed segments subtract only a full-vector baseline proven by an earlier source of the same session", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-resumed-"));
  try {
    const parent = count(10, 100); parent.payload.info.last_token_usage = { input_tokens: 40, output_tokens: 0, total_tokens: 40 };
    writeFileSync(join(home, "first.jsonl"), [record(0, "session_meta", { id: "same" }), parent].map(r => JSON.stringify(r)).join("\n"));
    const first = count(20, 150); first.payload.info.last_token_usage = { input_tokens: 50, output_tokens: 0, total_tokens: 50 };
    writeFileSync(join(home, "resumed.jsonl"), [record(15, "session_meta", { id: "same" }), first, count(30, 170)].map(r => JSON.stringify(r)).join("\n"));
    const data = await readUsageData(epoch, epoch + 100, { home, roots: [home] });
    assert.equal(buildUsageReport(data).summary.total_tokens, 170);
    assert.equal(data.events.find(e => e.source.endsWith("first.jsonl")).usage.total_tokens, 100);
    assert.equal(data.events.find(e => e.source.endsWith("resumed.jsonl")).usage.total_tokens, 50);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("delayed task-start logging does not discard requests inside explicit actual task boundaries", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-delayed-"));
  try {
    const rows = [record(0, "session_meta", { id: "delayed" }), event(4, "task_started", { turn_id: "own", started_at: epoch + 1 }),
      count(10, 100), usageRecord(20, "compact", { input_tokens: 50, output_tokens: 0 }, { turn_id: "own" }), compacted("compact"),
      event(30, "task_complete", { turn_id: "own", started_at: epoch + 1, completed_at: epoch + 30 })];
    writeFileSync(join(home, "delayed.jsonl"), rows.map(r => JSON.stringify(r)).join("\n"));
    const data = await readUsageData(epoch, epoch + 100, { home, roots: [home] });
    assert.equal(buildUsageReport(data).summary.total_tokens, 150);
    assert.equal(data.coverage.undatedUsage, 0);
    assert.ok(data.intervals.every(i => i.partial));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a compaction covered in one source is not added from a copied source without its counter", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-compact-covered-copy-"));
  try {
    const request = usageRecord(2, "shared", { input_tokens: 330, output_tokens: 0 });
    const copy = [record(0, "session_meta", { id: "copy" }), request, compacted("shared", 4)];
    const original = [record(0, "session_meta", { id: "original" }), count(1, 100), request, count(3, 430), compacted("shared", 4)];
    writeFileSync(join(home, "a-copy.jsonl"), copy.map(r => JSON.stringify(r)).join("\n"));
    writeFileSync(join(home, "z-original.jsonl"), original.map(r => JSON.stringify(r)).join("\n"));
    const data = await readUsageData(epoch, epoch + 100, { home, roots: [home] });
    assert.equal(buildUsageReport(data).summary.total_tokens, 430);
    assert.equal(data.events.filter(e => e.responseId).length, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("overlapping copied and resumed streams deduplicate after inherited counters are normalized", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-resumed-overlap-"));
  try {
    const write = (path, start, rows) => writeFileSync(join(home, path), [record(start, "session_meta", { id: "same" }), ...rows].map(r => JSON.stringify(r)).join("\n"));
    write("b-full-copy.jsonl", 0, [count(10, 100), count(20, 150), count(30, 170)]);
    const first = count(20, 150); first.payload.info.last_token_usage = { input_tokens: 50, output_tokens: 0, total_tokens: 50 };
    write("c-resumed.jsonl", 15, [first, count(30, 170)]);
    const data = await readUsageData(epoch, epoch + 100, { home, roots: [home] });
    assert.equal(buildUsageReport(data).summary.total_tokens, 170);
    assert.equal(data.events.length, 3);
    assert.equal(data.coverage.duplicateEvents, 2);
  } finally { rmSync(home, { recursive: true, force: true }); }
});


test("an old plain source outside the period still establishes a resumed baseline", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-old-baseline-"));
  try {
    const write = (path, start, rows, modified) => {
      writeFileSync(join(home, path), [record(start, "session_meta", { id: "same" }), ...rows].map(r => JSON.stringify(r)).join("\n"));
      utimesSync(join(home, path), epoch + modified, epoch + modified);
    };
    write("first.jsonl", 0, [count(10, 100)], 10);
    const first = count(20, 150); first.payload.info.last_token_usage = { input_tokens: 50, output_tokens: 0, total_tokens: 50 };
    write("resume.jsonl", 15, [first], 20);
    const data = await readUsageData(epoch + 15, epoch + 100, { home, roots: [home] });
    assert.equal(buildUsageReport(data).summary.total_tokens, 50);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("an excluded restored counter cannot suppress a valid original compaction", async () => {
  const home = mkdtempSync(join(tmpdir(), "codex-usage-undated-counter-"));
  try {
    const usage = { input_tokens: 50, output_tokens: 0, total_tokens: 50 };
    const original = [record(0, "session_meta", { id: "original" }), usageRecord(10, "compact", usage), compacted("compact", 11)];
    const copy = [record(50, "session_meta", { id: "copy" }), event(50, "task_started", { turn_id: "copy", started_at: epoch }),
      usageRecord(50, "compact", usage), event(50, "token_count", { info: { total_token_usage: usage } }), compacted("compact", 50),
      event(50, "task_complete", { turn_id: "copy", started_at: epoch, completed_at: epoch + 20 })];
    writeFileSync(join(home, "original.jsonl"), original.map(r => JSON.stringify(r)).join("\n"));
    writeFileSync(join(home, "copy.jsonl"), copy.map(r => JSON.stringify(r)).join("\n"));
    const data = await readUsageData(epoch, epoch + 100, { home, roots: [home] });
    assert.equal(buildUsageReport(data).summary.total_tokens, 50);
    assert.equal(data.events[0].sessionId, "original");
    assert.equal(data.coverage.undatedUsage, 1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("hourly activity bucketing matches clipped overlap at every boundary", () => {
  const dims = { model: "fixture", effort: "high", speed: "normal", sessionId: "one", partial: false };
  const intervals = [[-7200, -1], [-100, 1], [0, 3600], [3600, 7200], [3700, 3700], [7200, 10000], [10001, 11000], [-50, 11000]]
    .map(([start, end]) => ({ ...dims, start, end }));
  for (const hours of [1, 6]) {
    const buckets = usageBuckets([], intervals, [], 0, 10000, hours);
    for (const bucket of buckets) assert.equal(bucket.activeSeconds, intervals.reduce((sum, interval) => sum + Math.max(0, Math.min(interval.end, bucket.end) - Math.max(interval.start, bucket.start)), 0));
  }
  assert.deepEqual(usageBuckets([], [], [], 0, 0, 1), []);
});

function fullRangeSessionBuckets(data, report, hours) {
  return report.sessions.flatMap(session => usageBuckets(report.events.filter(e => e.sessionId === session.id),
    report.intervals.filter(i => i.sessionId === session.id), data.sessions, data.since, data.until, hours)
    .filter(b => b.start < session.end && b.end > session.start || b.total_tokens > 0)
    .map(b => ({ sessionId: session.id, ...b, start: Math.max(b.start, session.start), end: Math.min(b.end, session.end) })));
}

function sessionBucketCsv(buckets) {
  return csvText(buckets.map(({ series, ...b }) => ({ ...b, start: new Date(b.start * 1000).toISOString(),
    end: new Date(b.end * 1000).toISOString(), tokensPerClockHour: perHour(b.total_tokens, b.end - b.start), series })));
}

test("session exports exactly preserve full-range rows and CSV for filtered dimensions, overlaps and duplicate IDs", () => {
  const since = epoch + 1830.125, until = since + 2 * 86400 + 123.5;
  const dims = { model: 'model;"quoted"\nnext', effort: "high", speed: "normal" };
  const makeEvent = (sessionId, t, n = 10, extra = {}) => ({ ...dims, sessionId, t, turn: "turn", source: "fixture", line: 1,
    usage: { input_tokens: n, cached_input_tokens: n / 3, cache_write_input_tokens: n / 5, output_tokens: 2, reasoning_output_tokens: 1, total_tokens: n + 2 }, ...extra });
  const makeInterval = (sessionId, start, end, extra = {}) => ({ ...dims, sessionId, start, end, partial: false, ...extra });
  const ids = ["zero-boundary", "duplicate", '=session;"quoted"\nnext', "final", "zero-interior", "outside", "zero-tokens", "no-events"];
  const data = { since, until, sessions: [...ids.map(id => ({ id, parent: "", title: id, project: "fixture", sources: [] })),
    { id: "duplicate", parent: "root", title: "Duplicate parent metadata", project: "fixture", sources: [] }], snapshots: [],
    events: [makeEvent(ids[0], since + 21600), makeEvent(ids[1], since + 7200, 12), makeEvent(ids[2], since + 200, 50),
      makeEvent(ids[2], since + 21600, .2, { model: "other", effort: "low", speed: "fast" }), makeEvent(ids[2], since, .1),
      makeEvent(ids[2], since + 21600, .3), makeEvent(ids[3], until, 20), makeEvent(ids[4], since + 100, 2),
      makeEvent(ids[5], since - 10000, 4), makeEvent(ids[6], since + 3610, 0, { usage: emptyTokens() })],
    intervals: [makeInterval(ids[2], since + 3500, since + 21700), makeInterval(ids[2], since - 20, since + 3600),
      makeInterval(ids[2], since + 3600, since + 3600), makeInterval(ids[2], since + 25000, since + 26000, { turn: "unmeasured" }),
      makeInterval(ids[1], since + 7100, since + 7300), makeInterval(ids[3], until - 200, until + 100),
      makeInterval(ids[5], since - 20000, since - 10000), makeInterval(ids[6], since + 3601, since + 3620),
      makeInterval(ids[7], since, until)] };
  for (const filter of [{}, { effort: "high" }, { model: "other", speed: "fast" }, { sessionId: ids[2] }, { model: "missing" }]) {
    const report = buildUsageReport(data, filter), before = structuredClone({ data, report });
    for (const hours of [1, 6]) {
      const expected = fullRangeSessionBuckets(data, report, hours), actual = sessionUsageBuckets(data, report, hours);
      assert.deepEqual(actual, expected);
      assert.equal(sessionBucketCsv(actual), sessionBucketCsv(expected));
      if (!Object.keys(filter).length) {
        assert.deepEqual([...new Set(actual.map(b => b.sessionId))], [ids[2], "final", "duplicate", "zero-boundary", "zero-interior", "zero-tokens"]);
        assert.equal(actual.filter(b => b.sessionId === "duplicate").length, hours === 1 ? 4 : 2);
        assert.ok(actual.filter(b => b.sessionId === "duplicate").every(b => b.rootTokens === 0));
        assert.equal(actual.filter(b => b.sessionId === "duplicate").reduce((sum, b) => sum + b.subagentTokens, 0), 28);
        assert.ok(actual.some(b => b.total_tokens === 0));
        const zero = actual.find(b => b.sessionId === "zero-boundary");
        assert.equal(zero.start, zero.end);
        assert.equal(zero.total_tokens, 12);
        assert.ok(!actual.some(b => b.sessionId === "outside"));
        assert.ok(sessionBucketCsv(actual).includes('"\'=session;""quoted""\nnext"'));
      }
    }
    assert.deepEqual({ data, report }, before);
  }
  for (const empty of [{ ...data, events: [], intervals: [] }, { ...data, until: since }]) {
    const report = buildUsageReport(empty);
    for (const hours of [1, 6]) {
      assert.deepEqual(sessionUsageBuckets(empty, report, hours), []);
      assert.equal(sessionBucketCsv(sessionUsageBuckets(empty, report, hours)), "\uFEFF");
    }
  }
});

test("session exports retain original fractional grid boundaries and original event indices", () => {
  const dims = { model: "fractional", effort: "high", speed: "normal", sessionId: "one", turn: "turn" };
  for (const since of [123.0001, 123.1, epoch + .0001]) {
    for (const hours of [1, 6]) {
      const step = hours * 3600;
      for (const index of [1, 2, 3, 7, 11]) {
        const t = since + index * step;
        for (const intervals of [[], [{ ...dims, start: t - step / 2, end: t, partial: false }]]) {
          const data = { since, until: since + 13 * step + 123, sessions: [{ id: "one", parent: "" }], snapshots: [], intervals,
            events: [{ ...dims, t, usage: { ...emptyTokens(), input_tokens: 10, total_tokens: 10 } }] };
          const report = buildUsageReport(data);
          const expected = fullRangeSessionBuckets(data, report, hours), actual = sessionUsageBuckets(data, report, hours);
          assert.deepEqual(actual, expected, JSON.stringify({ since, hours, index, intervals }));
          assert.equal(sessionBucketCsv(actual), sessionBucketCsv(expected));
          if (since === 123.0001 && hours === 1 && index === 3 && !intervals.length) {
            assert.equal(actual.length, 2);
            assert.equal(actual[0].total_tokens, 0);
            assert.equal(actual[1].start, 10923.000100000001);
            assert.equal(actual[1].end, t);
            assert.equal(actual[1].total_tokens, 10);
          }
        }
      }
    }
  }
});

test("daily activity preserves local midnight across spring and autumn DST", () => {
  const previous = process.env.TZ;
  process.env.TZ = "Europe/Berlin";
  try {
    for (const [date, expectedHours] of [["2026-03-28T00:00:00", [24, 23, 24]], ["2026-10-24T00:00:00", [24, 25, 24]]]) {
      const start = new Date(date), end = new Date(date); end.setDate(end.getDate() + 3);
      const since = start.getTime() / 1000, until = end.getTime() / 1000;
      const intervals = [{ model: "fixture", effort: "high", speed: "normal", sessionId: "one", start: since - 1, end: until + 1, partial: false }];
      const buckets = usageBuckets([], intervals, [], since, until, 24);
      assert.deepEqual(buckets.map(b => (b.end - b.start) / 3600), expectedHours);
      assert.deepEqual(buckets.map(b => b.activeSeconds / 3600), expectedHours);
      assert.ok(buckets.every(b => new Date(b.start * 1000).getHours() === 0));
    }
  } finally { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; }
});

test("daily buckets exactly match exhaustive aggregation for unsorted fractional data and clipped DST days", () => {
  const previous = process.env.TZ;
  process.env.TZ = "Europe/Berlin";
  const sessions = [{ id: "root", parent: "" }, { id: "child", parent: "root" }];
  const dims = { model: "fixture", effort: "high", speed: "normal" };
  const exhaustive = (events, intervals, since, until) => {
    const buckets = [];
    for (let start = since; start < until;) {
      const midnight = new Date(start * 1000); midnight.setHours(24, 0, 0, 0);
      const end = Math.min(until, midnight.getTime() / 1000);
      const bucket = { ...emptyTokens(), start, end, activeSeconds: 0, rootTokens: 0, subagentTokens: 0, series: {} };
      for (const event of events.filter(e => e.t >= start && e.t < end)) {
        for (const key of Object.keys(emptyTokens())) bucket[key] += event.usage[key];
        const key = dimensionKey(event);
        bucket.series[key] = (bucket.series[key] ?? 0) + event.usage.total_tokens;
        bucket[sessions.some(s => s.id === event.sessionId && s.parent) ? "subagentTokens" : "rootTokens"] += event.usage.total_tokens;
      }
      for (const interval of intervals) bucket.activeSeconds += Math.max(0, Math.min(interval.end, end) - Math.max(interval.start, start));
      buckets.push(bucket);
      start = end;
    }
    return buckets;
  };
  try {
    for (const date of ["2026-03-28T12:30:00", "2026-10-24T12:30:00"]) {
      const start = new Date(date), end = new Date(date); end.setDate(end.getDate() + 4);
      const since = start.getTime() / 1000 + .125, until = end.getTime() / 1000 + .375;
      const empty = exhaustive([], [], since, until);
      const boundaries = [...empty.map(b => b.start), until];
      const timestamps = [...boundaries.flatMap(t => [t + .0001, t, t - .0001]),
        ...Array.from({ length: 500 }, (_, i) => since + (i * 7919.25) % (until - since))].reverse();
      const events = timestamps.map((t, i) => ({ ...dims, effort: i % 3 ? "high" : "medium", speed: i % 5 ? "normal" : "fast",
        sessionId: i % 2 ? "root" : "child", t, turn: "turn", source: "fixture", line: i + 1,
        usage: { input_tokens: i + 4, cached_input_tokens: i % 4, cache_write_input_tokens: i % 3, output_tokens: 3, reasoning_output_tokens: 2, total_tokens: i + 7 } }));
      const intervals = [[since - 100, since - 1], [since - 100, since], [until, until + 100], [until + 1, until + 100],
        [since - 100, until + 100], [until, since], [since, since], [until, until],
        ...boundaries.flatMap(t => [[t - .125, t + .375], [t, t], [t + .5, t - .5]]),
        ...empty.map(b => [b.start, b.end]),
        ...Array.from({ length: 80 }, (_, i) => { const t = since + (i * 13243.5) % (until - since); return [t, t + i * 170.25]; })]
        .reverse().map(([start, end]) => ({ ...dims, sessionId: "root", start, end, partial: false }));
      const before = structuredClone({ events, intervals, sessions });
      assert.deepEqual(usageBuckets(events, intervals, sessions, since, until, 24), exhaustive(events, intervals, since, until));
      assert.deepEqual({ events, intervals, sessions }, before);
      assert.deepEqual(usageBuckets([], [], sessions, since, until, 24), empty);
      assert.deepEqual(usageBuckets(events, intervals, sessions, since, since, 24), []);
      assert.deepEqual(usageBuckets(events, intervals, sessions, until, since, 24), []);
      for (const interval of intervals) {
        assert.deepEqual(usageBuckets([], [interval], sessions, since, until, 24), exhaustive([], [interval], since, until));
      }
      for (const [start, end] of [[NaN, since], [until, NaN], [NaN, NaN], [-Infinity, Infinity], [Infinity, Infinity], [-Infinity, -Infinity]]) {
        const intervals = [{ ...dims, sessionId: "root", start, end, partial: false }];
        assert.deepEqual(usageBuckets([], intervals, sessions, since, until, 24), exhaustive([], intervals, since, until));
      }
      const nonfiniteEvents = [NaN, Infinity, -Infinity].map(t => ({ ...events[0], t }));
      assert.deepEqual(usageBuckets(nonfiniteEvents, [], sessions, since, until, 24), empty);
    }
  } finally { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; }
});

test("large event-only, interval-heavy and mixed sessions keep exact bounds without argument spreading", () => {
  const dims = { model: "large", effort: "high", speed: "normal", sessionId: "large", turn: "turn" };
  const event = index => ({ ...dims, t: epoch + index, usage: { ...emptyTokens(), input_tokens: 1, total_tokens: 1 }, source: "fixture", line: index + 1 });
  const interval = (index, count) => ({ ...dims, effort: index % 2 ? "medium" : "high", start: epoch + index * 2 - count, end: epoch + index * 2 - count + 1, partial: false });
  for (const [eventCount, intervalCount] of [[150000, 0], [1, 150000], [80000, 80000]]) {
    const data = { since: epoch - 200000, until: epoch + 200000, generatedAt: epoch, sessions: [{ id: "large", title: "large", parent: "", project: "fixture", sources: [] }],
      events: Array.from({ length: eventCount }, (_, i) => event(i)), intervals: Array.from({ length: intervalCount }, (_, i) => interval(i, intervalCount)), snapshots: [], coverage: {} };
    const report = buildUsageReport(data);
    assert.equal(report.summary.total_tokens, eventCount);
    assert.equal(report.sessions[0].models[0].requests, eventCount);
    assert.equal(report.sessions[0].start, epoch - intervalCount);
    assert.equal(report.sessions[0].end, epoch + Math.max(eventCount - 1, intervalCount - 1));
    assert.deepEqual(buildUsageReport(data, { model: "no-match" }).sessions, []);
    assert.equal(buildUsageReport(data, { model: "large", effort: "high", speed: "normal", sessionId: "large" }).summary.total_tokens, eventCount);
  }
});

test("quota ownership compares each identity field and preserves exclusion precedence", () => {
  const dims = { model: "model", effort: "high", speed: "normal" };
  const interval = { ...dims, sessionId: "one", start: 0, end: 1200, partial: false };
  const snapshots = Array.from({ length: 7 }, (_, i) => ({ ...dims, sessionId: "one", t: i * 200, usedPercent: i, resetsAt: 10000, limitId: "codex", windowMinutes: 10080, source: "fixture", line: i + 1, reliable: true }));
  const analyze = (intervals, points = snapshots) => analyzeQuota({ intervals, snapshots: points }, "codex/10080");
  const equal = analyze([{ ...interval }, { ...interval }]);
  assert.equal(equal.windows.length, 1);
  assert.equal(equal.windows[0].category, "isolated");
  assert.equal(equal.selected[0].observedPp, 6);
  for (const [field, value] of [["sessionId", "two"], ["model", "other"], ["effort", "medium"], ["speed", "fast"]]) {
    assert.equal(analyze([interval, { ...interval, [field]: value }]).windows[0].category, "parallel_or_switch");
    assert.equal(analyze([interval], snapshots.map((s, i) => i ? { ...s, [field]: value } : s)).windows[0].category, "snapshot_owner_changed");
  }
  assert.equal(analyze([interval, { ...interval, sessionId: "two", partial: true }]).windows[0].category, "uncertain_activity");
  assert.equal(analyze([{ ...interval, end: 50 }, { ...interval, start: 100 }]).windows[0].category, "activity_gap");
  assert.equal(analyze([{ ...interval, partial: true }], snapshots.map((s, i) => ({ ...s, usedPercent: i ? 9 : 10 }))).windows[0].category, "stale_counter");
  assert.equal(analyze([{ ...interval, partial: true }], snapshots.map(s => ({ ...s, usedPercent: 100 }))).windows[0].category, "quota_at_100");
  const unknown = { model: "unknown", effort: "unknown", speed: "unknown" };
  assert.equal(analyze([{ ...interval, ...unknown }, { ...interval, ...unknown }], snapshots.map(s => ({ ...s, ...unknown }))).windows[0].category, "isolated");
});

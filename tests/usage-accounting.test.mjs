import assert from "node:assert/strict";
import { test } from "node:test";
import { createUsageAccounting } from "../lib/usage-accounting.ts";

const usage = input_tokens => ({ input_tokens });
const position = (t, line = t) => ({ sessionId: "same", turn: "turn", t, line, model: "model", effort: "high", speed: "normal" });
const reading = (total, last) => ({ total_token_usage: usage(total), last_token_usage: last === undefined ? undefined : usage(last) });
const owned = { owned: true, forked: false };
const dated = () => true;

test("a carried reading cannot cover compaction, but a later increment can", () => {
  for (const [since, next, expected] of [[0, 130, [100, 100, 30]], [15, 130, [100, 30]], [15, 200, [100]]]) {
    const accounting = createUsageAccounting(since, 50, new Set(["same"]));
    // The catalog can deliver the resumed file first.
    const resume = accounting.beginFile("resume");
    resume.request(position(16), "compact", usage(100), undefined, true);
    resume.compacted("compact");
    resume.counter(position(20), reading(100, 100), owned);
    resume.counter(position(30), reading(next), owned);
    resume.finish(dated);
    const first = accounting.beginFile("first");
    first.counter(position(10), reading(100), owned);
    first.finish(dated);
    const { events, coverage } = accounting.finish();
    assert.deepEqual(events.map(event => event.usage.total_tokens), expected);
    assert.equal(events.filter(event => event.responseId === "compact").length, next === 200 ? 0 : 1);
    assert.equal(coverage.duplicateEvents, 1);
  }
});

test("only the normalized first resumed increment can cover a compaction", () => {
  for (const [charge, expected] of [[30, [30]], [130, [130, 30]]]) {
    const accounting = createUsageAccounting(15, 50, new Set(["same"]));
    const first = accounting.beginFile("first");
    first.counter(position(10), reading(100), owned);
    first.finish(dated);
    const resume = accounting.beginFile("resume");
    resume.request(position(16), "compact", usage(charge), undefined, true);
    resume.compacted("compact");
    resume.counter(position(20), reading(130, 30), owned);
    resume.finish(dated);
    assert.deepEqual(accounting.finish().events.map(event => event.usage.total_tokens), expected);
  }
});

test("only validated fork readings establish a baseline and restored usage is excluded", () => {
  const accounting = createUsageAccounting(0, 50, new Set());
  const file = accounting.beginFile("fork");
  const fork = { owned: true, forked: true };
  file.counter(position(1), { total_token_usage: { input_tokens: 500, total_tokens: 100 } }, fork);
  file.counter(position(2), reading(100, 20), fork);
  file.counter(position(3), reading(130), fork);
  file.finish(event => event.t !== 2);
  const { events, coverage } = accounting.finish();
  assert.deepEqual(events.map(event => [event.line, event.usage.total_tokens]), [[3, 30]]);
  assert.deepEqual(coverage, { invalidUsage: 1, undatedUsage: 1, duplicateEvents: 0 });
});

test("copied files preserve the highest multiplicity of equal increments at one timestamp", () => {
  const accounting = createUsageAccounting(0, 50, new Set(["same"]));
  for (const [name, count] of [["first", 1], ["copy", 2], ["another", 2]]) {
    const file = accounting.beginFile(name);
    for (let i = 1; i <= count; i++) file.counter(position(10, i), reading(i * 10), owned);
    file.finish(dated);
  }
  const { events, coverage } = accounting.finish();
  assert.deepEqual(events.map(event => [event.source, event.line]), [["first", 1], ["copy", 2]]);
  assert.equal(coverage.duplicateEvents, 3);
});

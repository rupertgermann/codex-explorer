import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { constants, zstdCompressSync } from "node:zlib";
import { ZstdFrameCheck } from "../lib/zstd-frame-check.ts";
import { SessionRepository } from "../lib/sessions.ts";

function archive(t) {
  const root = fs.mkdtempSync(join(tmpdir(), "search-ranking-"));
  const repository = new SessionRepository(root);
  const opens = [];
  const original = fs.createReadStream;
  fs.createReadStream = (path, ...args) => {
    opens.push(basename(path));
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.createReadStream = original;
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const write = (name, minute, message = "needle") => {
    const header = { type: "session_meta", timestamp: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), payload: { id: name } };
    const data = JSON.stringify(header) + "\n" + JSON.stringify({ type: "event_msg", payload: { type: "user_message", message } }) + "\n";
    fs.writeFileSync(join(root, name), name.endsWith(".zst") ? zstdCompressSync(data) : data);
  };
  return { root, repository, opens, write };
}

test("a warm search reads excerpts only for winners and re-ranks changed headers", async t => {
  const { repository, opens, write } = archive(t);
  for (let i = 0; i < 130; i++) write(i + ".jsonl", i);
  await repository.catalog();
  opens.length = 0;
  const results = await repository.search("needle");
  assert.deepEqual(opens.sort(), results.map(r => r.path).sort());
  write("0.jsonl", 200);
  const refreshed = await repository.search("needle");
  assert.equal(refreshed[0].path, "0.jsonl");
  assert.equal(refreshed.at(-1).path, "31.jsonl");
});

test("failed and empty leading excerpts are backfilled, and only the failure is reported", async t => {
  const { root, repository, opens, write } = archive(t);
  for (let i = 0; i <= 101; i++) write(i + ".jsonl", i);
  const blank = { type: "session_meta", timestamp: "2027-01-01", payload: { note: "needle" } };
  fs.writeFileSync(join(root, "blank.jsonl"), JSON.stringify(blank) + "\n");
  const empty = join(root, "no-match.txt");
  fs.writeFileSync(empty, "no longer matches");
  await repository.catalog();
  opens.length = 0;
  const unreadable = [];
  const open = fs.createReadStream;
  fs.createReadStream = (path, ...args) => {
    if (path === join(root, "101.jsonl")) return open(empty, ...args);
    if (path === join(root, "100.jsonl")) throw new Error("file became unreadable");
    return open(path, ...args);
  };
  syncBuiltinESMExports();
  const results = await repository.search("needle", { onUnreadable: path => unreadable.push(path) });
  assert.deepEqual(unreadable, ["100.jsonl"]);
  assert.deepEqual(results.map(r => r.path), Array.from({ length: 100 }, (_, i) => (99 - i) + ".jsonl"));
});

test("one compressed stream supplies both header and hits, including legacy and ambiguous metadata", async t => {
  const { root, repository, opens, write } = archive(t);
  write("one.jsonl.zst", 1, "needle 🦊");
  const legacy = JSON.stringify({ type: "event_msg", timestamp: "2025-01-01", payload: { message: "needle" } }) + "\n";
  const embedded = JSON.stringify({ type: "session_meta", payload: { id: "parent" } });
  for (const [name, content] of [["legacy", legacy], ["ambiguous", legacy.repeat(4) + embedded], ["oversized", legacy + "x".repeat(2 ** 21)]]) {
    fs.writeFileSync(join(root, name + ".jsonl.zst"), zstdCompressSync(content));
  }
  const results = await repository.search("needle");
  assert.equal(results.length, 4);
  assert.deepEqual(opens.sort(), results.map(r => r.path).sort());
  assert.equal(results.find(r => r.id === "legacy").startedAt, Date.parse("2025-01-01"));
  assert.deepEqual(results.filter(r => r.incompleteMetadata).map(r => r.id).sort(), ["ambiguous", "oversized"]);
  assert.equal(results.find(r => r.id === "one.jsonl.zst").matches[0].excerpt, "needle 🦊");
});

test("warm compressed ranking skips older verified files, backfills misses and reports newly corrupt files", async t => {
  const { root, repository, opens, write } = archive(t);
  for (let i = 0; i < 120; i++) write(i + ".jsonl.zst", i, i === 1 ? "rare needle" : "needle");
  const cold = await repository.search("needle");
  assert.equal(opens.length, 120);
  opens.length = 0;
  assert.deepEqual(await repository.search("needle"), cold);
  assert.deepEqual(opens.sort(), cold.map(r => r.path).sort());
  assert.deepEqual((await repository.search("rare")).map(r => r.path), ["1.jsonl.zst"]);
  fs.writeFileSync(join(root, "0.jsonl.zst"), "invalid compressed data");
  write("2.jsonl.zst", 130);
  const unreadable = [];
  const refreshed = await repository.search("needle", { onUnreadable: path => unreadable.push(path) });
  assert.deepEqual(unreadable, ["0.jsonl.zst"]);
  assert.equal(refreshed.length, 100);
  assert.equal(refreshed[0].path, "2.jsonl.zst");
});

test("three early hits do not certify an unreadable compressed tail for later queries", async t => {
  const { root, repository, write } = archive(t);
  for (let i = 1; i <= 100; i++) write(i + ".jsonl.zst", i, "other");
  const header = JSON.stringify({ type: "session_meta", timestamp: "2025-01-01", payload: { id: "old" } });
  // The decoder emits one 16 KiB chunk with all hits, then fails on the checksum.
  const data = header + "\n" + '{"type":"event_msg","message":"needle"}\n'.repeat(3) + "x".repeat(24 * 1024);
  const compressed = zstdCompressSync(data, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
  compressed[compressed.length - 1] ^= 1;
  fs.writeFileSync(join(root, "old.jsonl.zst"), compressed);
  const unreadable = [];
  const options = { onUnreadable: path => unreadable.push(path) };
  const results = await repository.search("needle", options);
  assert.deepEqual(results.map(result => result.path), ["old.jsonl.zst"]);
  assert.deepEqual(results[0].matches.map(match => match.line), [2, 3, 4]);
  assert.deepEqual(unreadable, []);
  assert.equal((await repository.search("other", options)).length, 100);
  assert.deepEqual(unreadable, ["old.jsonl.zst"]);
});

test("complete compressed scans skip repeats, refinements and unseen misses while still verifying possible hits", async t => {
  const { repository, opens, write } = archive(t);
  write("one.jsonl.zst", 1, "abc bcd cde def efg");
  write("two.jsonl.zst", 2, "abcdefg quartz");
  // Every trigram of the query and its refinement occurs in one, but neither phrase does.
  const cold = await repository.search("abcdef");
  assert.deepEqual(cold.map(r => r.path), ["two.jsonl.zst"]);
  const contextual = /^(az|lt|tr)(-|$)/i.test(Intl.DateTimeFormat().resolvedOptions().locale);
  for (const query of ["ABCDEF", "abcdefg", "quartz"]) {
    opens.length = 0;
    assert.deepEqual((await repository.search(query)).map(r => r.path), ["two.jsonl.zst"]);
    assert.deepEqual(opens.sort(), contextual ? ["one.jsonl.zst", "two.jsonl.zst"] : ["two.jsonl.zst"]);
  }
  write("one.jsonl.zst", 5, "abcdefg quartz");
  assert.deepEqual((await repository.search("abcdefg")).map(r => r.path), ["one.jsonl.zst", "two.jsonl.zst"]);
});

test("a hit beyond the excerpt limit is indexed even in the same decoded chunk", async t => {
  const { repository, root } = archive(t);
  const header = JSON.stringify({ type: "session_meta", payload: { id: "tail" } });
  fs.writeFileSync(join(root, "tail.jsonl.zst"), zstdCompressSync(header + "\n" + "first\n".repeat(3) + "fourth needle\n"));
  assert.equal((await repository.search("first"))[0].matches.length, 3);
  assert.equal((await repository.search("fourth"))[0].matches[0].line, 5);
});

test("a skipped excerpt is not a negative match, and a partial scan cannot rule out a later hit", async t => {
  const { repository, root, write, opens } = archive(t);
  // Pick the two candidates after 13 complete batches in the archive's traversal order.
  for (let i = 1; i <= 106; i++) write(i + ".jsonl.zst", i, "needle");
  const entries = await fs.promises.readdir(root, { withFileTypes: true });
  const [old, tail] = entries.slice(-2).map(entry => entry.name);
  write(old, 0, "needle special");
  const header = JSON.stringify({ type: "session_meta", timestamp: "2025-01-01", payload: { id: "tail" } });
  fs.writeFileSync(join(root, tail), zstdCompressSync(header + "\n" + "needle\n".repeat(3) + "x".repeat(64000) + "late marker\n"));
  assert.equal((await repository.search("needle")).length, 100);
  assert.ok(opens.indexOf(old) >= 104);
  assert.deepEqual((await repository.search("needle special")).map(r => r.path), [old]);
  assert.deepEqual((await repository.search("late marker")).map(r => r.path), [tail]);
});

test("trigram checks respect Unicode case mapping, UTF-8 boundaries and cross-chunk hits", async t => {
  const { repository, root } = archive(t);
  const header = JSON.stringify({ type: "session_meta", payload: { id: "boundary" } }) + "\n";
  const data = (header.padEnd(16382, "x") + "ABCD ").padEnd(32767, "x") + "Kelvin café 東京 ";
  fs.writeFileSync(join(root, "boundary.jsonl.zst"), zstdCompressSync(data));
  assert.deepEqual(await repository.search("absent"), []);
  for (const query of ["abcd", "kelvin", "CAFÉ", "東京"]) {
    assert.deepEqual((await repository.search(query)).map(r => r.path), ["boundary.jsonl.zst"]);
  }
});

test("truncated Zstandard frames never become cached misses", async t => {
  const { root, repository, opens } = archive(t);
  const frame = zstdCompressSync("needle".repeat(20000), { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
  for (const [file, length] of [["empty", 0], ["header", 3], ["payload", -5], ["checksum", -1]]) {
    fs.writeFileSync(join(root, file + ".jsonl.zst"), frame.subarray(0, length));
  }
  for (let i = 0; i < 2; i++) {
    opens.length = 0;
    const unreadable = [];
    assert.deepEqual(await repository.search("absent", { onUnreadable: path => unreadable.push(path) }), []);
    assert.deepEqual(unreadable.sort(), ["checksum.jsonl.zst", "empty.jsonl.zst", "header.jsonl.zst", "payload.jsonl.zst"]);
    assert.deepEqual(opens.sort(), unreadable);
  }
});

test("the frame check handles split headers and only certifies a single fully consumed frame", () => {
  const frame = zstdCompressSync("x".repeat(300000), { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
  for (const input of [frame, Buffer.concat([frame, frame])]) {
    const check = new ZstdFrameCheck();
    for (let i = 0; i < input.length; i++) check.add(input.subarray(i, i + 1));
    check.finish(input.length);
    assert.equal(check.verifiedSize, input === frame ? frame.length : undefined);
  }
});

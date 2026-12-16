import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { SessionRepository } from "../lib/sessions.ts";

// Run each size in a fresh process. Only compressed transcript opens are counted.
const size = Number(process.argv[2] ?? 1000);
const long = process.argv[3] === "long";
const rows = long ? 128 : 4;
assert.ok(Number.isSafeInteger(size) && size > 0);
const root = fs.mkdtempSync(join(tmpdir(), "selective-search-"));
const original = fs.createReadStream;
let opens = 0;
fs.createReadStream = (path, ...args) => {
  if (path.endsWith(".zst")) opens++;
  return original(path, ...args);
};
syncBuiltinESMExports();

const rare = "cobalt migration";
const unseen = ["quartz exporter", "juniper gateway", "walnut replica"];
const markers = [rare + " retry", ...unseen];
const expected = [];
const repo = new SessionRepository(root);
function transcript(index, path, startedAt) {
  const marker = markers.find((_, offset) => index % (long ? 37 : 997) === offset) ?? "";
  const lines = [JSON.stringify({ type: "session_meta", timestamp: new Date(startedAt).toISOString(), payload: { id: path } })];
  let seed = index + 1;
  for (let row = 0; row < rows; row++) {
    let detail = "x".repeat(1000);
    if (long) {
      // Mix natural language, paths, identifiers, code, Unicode and dense tool output.
      const ids = Array.from({ length: index % 4 === 0 ? 116 : 12 }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed.toString(16);
      });
      detail = ("Inspect src/lib/cache.ts for invalidation after a failed request. " +
        "const updated = await readRecord(key, { signal }); Résumé 🦊 / 東京 ").repeat(7) + ids.join(" ");
    }
    const message = `broad needle ${row >= rows - 3 ? marker : ""} ${detail}`;
    lines.push(JSON.stringify({ type: "event_msg", payload: { type: "user_message", message } }));
  }
  expected.push({ path, startedAt, marker });
  return lines.join("\n") + "\n";
}

async function measure(label, queries) {
  const times = [], reads = [];
  for (const query of queries) {
    const broad = query === "broad needle";
    const paths = expected.filter(row => broad || row.marker.includes(query)).slice(0, 100).map(row => row.path);
    const unreadable = [];
    opens = 0;
    const start = performance.now();
    const results = await repo.search(query, { onUnreadable: path => unreadable.push(path) });
    times.push(Math.round(performance.now() - start));
    reads.push(opens);
    assert.deepEqual(unreadable, []);
    assert.deepEqual(results.map(result => result.path), paths);
    assert.ok(results.every(result => result.matches.length === 3 && result.matches.every((match, index) =>
      match.kind === "user" && match.line === (broad ? 2 : rows - 1) + index && match.excerpt.includes(query))));
  }
  console.log(JSON.stringify({ size, long, label, times, reads }));
}

try {
  for (let i = 0; i < size; i++) {
    const folder = String(Math.floor(i / 1000));
    if (i % 1000 === 0) fs.mkdirSync(join(root, folder));
    const path = join(folder, String(i).padStart(6, "0") + ".jsonl.zst");
    const startedAt = Date.UTC(2026, 0, 1) + ((i * 439) % size) * 60_000;
    fs.writeFileSync(join(root, path), zstdCompressSync(transcript(i, path, startedAt)));
  }
  expected.sort((a, b) => b.startedAt - a.startedAt || a.path.localeCompare(b.path));
  await measure("cold", [rare]);
  await measure("repeat", [rare, rare, rare]);
  await measure("refine", [rare + " retry"]);
  await measure("unseen", unseen);
  await measure("broad", Array(3).fill("broad needle"));
} finally {
  fs.createReadStream = original;
  syncBuiltinESMExports();
  fs.rmSync(root, { recursive: true, force: true });
}

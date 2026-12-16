import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { SessionRepository } from "../lib/sessions.ts";

// Run unchanged in each checkout. Fixture setup and result checks are outside the timer.
if (process.argv[2] === "--archive") {
  await benchmark(Number(process.argv[3]), process.argv[4]);
} else {
  const sizes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [1_000, 10_000, 50_000];
  for (const size of sizes) {
    assert.ok(Number.isSafeInteger(size) && size > 0);
    for (const format of ["plain", "compressed", "mixed"]) {
      // Each archive gets fresh process-wide caches, regardless of the previous archive's size.
      execFileSync(process.execPath, [process.argv[1], "--archive", String(size), format], { stdio: "inherit" });
    }
  }
}

async function benchmark(size, format) {
  const root = mkdtempSync(join(tmpdir(), "explorer-search-"));
  try {
    const expected = [];
    for (let i = 0; i < size; i++) {
      const id = String(i).padStart(6, "0");
      const folder = String(Math.floor(i / 1000));
      if (i % 1000 === 0) mkdirSync(join(root, folder));
      const compressed = format === "compressed" || (format === "mixed" && i % 2 === 1);
      const path = join(folder, id + (compressed ? ".jsonl.zst" : ".jsonl"));
      const startedAt = Date.UTC(2026, 0, 1) + ((i * 439) % size) * 60_000;
      const selective = i % 997 === 0;
      const header = { type: "session_meta", timestamp: new Date(startedAt).toISOString(), payload: { id } };
      const message = "broad needle " + (selective ? "rare phrase " : "") + "x".repeat(1000);
      const row = { type: "event_msg", payload: { type: "user_message", message } };
      const data = JSON.stringify(header) + "\n" + (JSON.stringify(row) + "\n").repeat(4);
      writeFileSync(join(root, path), compressed ? zstdCompressSync(data) : data);
      expected.push({ path, startedAt, selective });
    }
    expected.sort((a, b) => b.startedAt - a.startedAt || a.path.localeCompare(b.path));
    const repo = new SessionRepository(root);
    for (const query of ["broad needle", "rare phrase"]) {
      const paths = expected.filter(row => query === "broad needle" || row.selective).slice(0, 100).map(row => row.path);
      const times = [];
      for (let run = 0; run < 4; run++) {
        const unreadable = [];
        const start = performance.now();
        const results = await repo.search(query, { onUnreadable: path => unreadable.push(path) });
        times.push(Math.round(performance.now() - start));
        assert.deepEqual(unreadable, []);
        assert.deepEqual(results.map(result => result.path), paths);
        assert.ok(results.every(result => result.matches.length === 3 && result.matches.every((match, index) =>
          match.kind === "user" && match.line === index + 2 && match.excerpt.includes(query))));
      }
      console.log(JSON.stringify({ size, format, query, firstMs: times[0], medianWarmMs: times.slice(1).sort((a, b) => a - b)[1], times }));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) return nextResolve(new URL(`../${specifier.slice(2)}.ts`, import.meta.url).href, context);
    return nextResolve(specifier === "next/server" ? "next/server.js" : specifier, context);
  },
});

const { NextRequest } = await import("next/server.js");
const { SessionRepository } = await import("../lib/sessions.ts");
const routes = await Promise.all(["document", "transcript", "raw"].map(async (name) => ({
  name, GET: (await import(`../app/api/sessions/${name}/route.ts`)).GET,
})));

function archive(t) {
  const directory = mkdtempSync(join(tmpdir(), "session-path-api-"));
  const root = join(directory, "archive");
  mkdirSync(root);
  const previous = process.env.CODEX_SESSIONS_DIRECTORY;
  process.env.CODEX_SESSIONS_DIRECTORY = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_SESSIONS_DIRECTORY;
    else process.env.CODEX_SESSIONS_DIRECTORY = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, root };
}

function writeSession(directory, filename, message) {
  const content = `${JSON.stringify({ type: "session_meta", payload: { id: "fixture-session", cwd: "/fixture" } })}\n${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message } })}\n`;
  writeFileSync(join(directory, filename), filename.endsWith(".zst") ? zstdCompressSync(content) : content);
}

async function request(route, path) {
  return route.GET(new NextRequest(`http://localhost/api/sessions/${route.name}?${new URLSearchParams({ path })}`));
}

test("archive and search keep readable files and report bad compressed files without weakening strict inspection", async t => {
  const { root } = archive(t);
  writeSession(root, "healthy.jsonl", "healthy conversation");
  writeFileSync(join(root, "broken.jsonl.zst"), "invalid compressed data");
  const { GET: catalog } = await import("../app/api/sessions/route.ts");
  const { GET: search } = await import("../app/api/sessions/search/route.ts");
  const list = await (await catalog(new NextRequest("http://localhost/api/sessions"))).json();
  const result = await (await search(new NextRequest("http://localhost/api/sessions/search?q=healthy"))).json();
  assert.deepEqual(list.unreadable, ["broken.jsonl.zst"]);
  assert.deepEqual(list.sessions.map(s => s.path), ["healthy.jsonl"]);
  assert.deepEqual(result.unreadable, list.unreadable);
  assert.deepEqual(result.results.map(s => s.path), ["healthy.jsonl"]);
  await assert.rejects(new SessionRepository(root).catalog());
});

test("the search route passes cancellation through and reports the 20-second timeout", async t => {
  archive(t);
  const { GET } = await import("../app/api/sessions/search/route.ts");
  const url = "http://localhost/api/sessions/search?q=needle";
  const controller = new AbortController();
  const pending = GET(new NextRequest(url, { signal: controller.signal }));
  controller.abort(new Error("Search cancelled"));
  assert.match((await (await pending).json()).error, /Search cancelled/);

  const timeout = t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort());
  const response = await GET(new NextRequest(url));
  assert.equal(timeout.mock.calls[0].arguments[0], 20_000);
  assert.equal(response.status, 408);
  assert.match((await response.json()).error, /exceeded 20 seconds/);
});

test("search returns readable matches alongside inaccessible plain sessions", async t => {
  const { root } = archive(t);
  const blocked = "nested/blocked file.jsonl";
  mkdirSync(join(root, "nested"));
  writeSession(root, blocked, "needle in inaccessible file");
  writeSession(root, "healthy.jsonl", "needle in readable file");
  chmodSync(join(root, blocked), 0);
  try {
    readFileSync(join(root, blocked));
    return t.skip("This account can read files regardless of their permission bits.");
  } catch (error) {
    assert.equal(error.code, "EACCES");
  }
  const { GET: search } = await import("../app/api/sessions/search/route.ts");
  const response = await search(new NextRequest("http://localhost/api/sessions/search?q=needle"));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.unreadable, [blocked]);
  assert.deepEqual(result.results.map(session => session.path), ["healthy.jsonl"]);
});

test("session content endpoints reject ancestor links escaping to a sibling with the archive prefix", async (t) => {
  const { directory, root } = archive(t);
  const outside = join(directory, "archive-outside");
  mkdirSync(outside);
  writeSession(outside, "secret.jsonl", "OUTSIDE_SESSION_CONTENT");
  symlinkSync(outside, join(root, "linked"), "dir");
  for (const route of routes) {
    await t.test(route.name, async () => {
      const response = await request(route, "linked/secret.jsonl");
      const body = await response.text();
      assert.equal(response.status, 404);
      assert.ok(!body.includes("OUTSIDE_SESSION_CONTENT"));
    });
  }
});

test("unresolvable session ancestors return 404 without exposing the archive path", async t => {
  const { root } = archive(t);
  symlinkSync("loop", join(root, "loop"), "dir");
  for (const route of routes) {
    const response = await request(route, "loop/secret.jsonl");
    assert.equal(response.status, 404, route.name);
    assert.ok(!(await response.text()).includes(root), route.name);
  }
});

for (const linkedRoot of [false, true]) {
  test(`session content endpoints read plain and compressed files from a ${linkedRoot ? "linked" : "regular"} archive root`, async (t) => {
    const { directory, root } = archive(t);
    if (linkedRoot) {
      const link = join(directory, "archive-link");
      symlinkSync(root, link, "dir");
      process.env.CODEX_SESSIONS_DIRECTORY = link;
    }
    const nested = join(root, "2026");
    mkdirSync(nested);
    for (const filename of ["valid.jsonl", "valid.jsonl.zst"]) {
      writeSession(nested, filename, "IN_ROOT_SESSION_CONTENT");
      const path = `2026/${filename}`;
      for (const route of routes) {
        await t.test(`${route.name}: ${filename}`, async () => {
          const response = await request(route, path);
          const body = await response.text();
          assert.equal(response.status, 200);
          assert.ok(body.includes("IN_ROOT_SESSION_CONTENT"));
          if (route.name === "transcript") {
            const records = body.trim().split("\n").map((line) => JSON.parse(line));
            assert.equal(records.at(-1).type, "complete");
            assert.equal(records.at(-1).session.path, path);
          } else {
            assert.equal(JSON.parse(body).path, path);
          }
        });
      }
    }
  });
}

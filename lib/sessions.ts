import { newestFirst, insertRankedMatch, canRank, type SearchRank } from "./session-search-ranking.ts";
import { cachedFilter, rulesOutMatch, saveFilter, searchProbe, TrigramFilterBuilder } from "./session-search-filter.ts";
import { revisionFromStat, SessionFileCache, sessionFileRevision } from "./session-file-cache.ts";
import { ZstdFrameCheck } from "./zstd-frame-check.ts";
import { sessionCalendar } from "./session-tree.ts";
import { spawn } from "node:child_process";
import { createReadStream, existsSync, lstatSync, openSync, closeSync, readSync, realpathSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { createZstdDecompress } from "node:zlib";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";

export type SessionProvenance = "user" | "codex" | "automation" | "unknown";

export type SessionSummary = {
  id: string;
  path: string;
  filename: string;
  startedAt: number;
  estimatedStart?: boolean;
  incompleteMetadata?: boolean;
  modifiedAt: number;
  size: number;
  cwd: string;
  project: string;
  source: string;
  originator: string;
  provenance: SessionProvenance;
  parentThreadId: string;
};

export type SessionSearchMatch = {
  line: number;
  kind: "user" | "assistant" | "tool" | "metadata" | "raw";
  excerpt: string;
};

export type SessionSearchResult = SessionSummary & {
  matches: SessionSearchMatch[];
};

export type SessionCatalog = {
  root: string;
  unreadable?: string[];
  indexedAt: number;
  sessions: SessionSummary[];
  totals: { sessions: number; bytes: number; projects: number; activeDays: number };
  months: { month: string; sessions: number; bytes: number }[];
  topProjects: { project: string; sessions: number; bytes: number }[];
};

export type SessionEntry = {
  id: string;
  timestamp: number;
  kind: "user" | "assistant" | "tool";
  phase?: string;
  text?: string;
  name?: string;
  detail?: string;
  truncated?: boolean;
};

export type SessionDetail = SessionSummary & {
  title: string;
  model: string;
  effort: string;
  entries: SessionEntry[];
  metrics: {
    events: number;
    userMessages: number;
    assistantMessages: number;
    toolCalls: number;
    durationMs: number;
    scannedBytes: number;
    skippedLines: number;
  };
  eventTypes: { type: string; count: number }[];
  truncation: {
    scanLimitReached: boolean;
    entryLimitReached: boolean;
    oversizedRecords: number;
    invalidRecords: number;
  };
  truncated: boolean;
};

export type SessionScanUpdate =
  | { type: "entry"; entry: SessionEntry }
  | { type: "progress"; scannedBytes: number; totalBytes: number };

export type RawSessionPage = {
  path: string;
  offset: number;
  bytes: number;
  byteLimit: number;
  fileSize: number;
  previousOffset: number | null;
  nextOffset: number | null;
  startsMidLine: boolean;
  endsMidLine: boolean;
  text: string;
};

export type JsonRecord = {
  timestamp?: unknown;
  type?: unknown;
  payload?: unknown;
};

const DETAIL_SCAN_LIMIT = 32 * 1024 * 1024;
const LINE_SIZE_LIMIT = 2 * 1024 * 1024;
const ENTRY_LIMIT = 1_500;
const FULL_ENTRY_LIMIT = 20_000;
const ENTRY_TEXT_LIMIT = 100_000;
const SEARCH_TIMEOUT_MS = 20_000;
const EXCERPT_LIMIT = 3;
const PROGRESS_INTERVAL = 4 * 1024 * 1024;
const sessionCatalogCache = new Map<string, SessionCatalog>();
const summaryCache = new SessionFileCache<SessionSummary>(8 * 1024 * 1024, "scan-resistant");
// Compact rank keys outlive evicted headers. No queries, matches or transcript content.
const searchRanks = new SessionFileCache<number>(16 * 1024 * 1024, "scan-resistant");

export class SessionPathError extends Error {
  constructor(message = "The requested JSONL file is outside the sessions directory.") {
    super(message);
    this.name = "SessionPathError";
  }
}

export class SessionSearchError extends Error {
  constructor(message = "The session search could not be completed.") {
    super(message);
    this.name = "SessionSearchError";
  }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function string(value: unknown) {
  return typeof value === "string" ? value : "";
}

function timestamp(value: unknown, fallback: number) {
  const parsed = Date.parse(string(value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

export const sessionFileKey = (path: string) => path.replace(/\.zst$/i, "");
const isSessionFile = (path: string) => /\.jsonl(?:\.zst)?$/i.test(path);

async function* sessionStream(path: string, signal?: AbortSignal, frame?: ZstdFrameCheck) {
  signal?.throwIfAborted();
  const source = createReadStream(path, { highWaterMark: 64 * 1024, signal });
  if (!path.endsWith(".zst")) { yield* source; return; }
  const decoder = createZstdDecompress();
  source.on("error", error => decoder.destroy(error));
  if (frame) source.on("data", chunk => frame.add(chunk as Buffer));
  source.pipe(decoder);
  try {
    yield* decoder;
    frame?.finish(decoder.bytesWritten);
  } finally {
    source.destroy();
    decoder.destroy();
  }
}

async function* catalogPaths(root: string, signal?: AbortSignal, directory = root): AsyncGenerator<string> {
  signal?.throwIfAborted();
  if (!existsSync(directory)) return;
  let visited = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (++visited % 128 === 0) await setImmediate();
    signal?.throwIfAborted();
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* catalogPaths(root, signal, path);
    else if (entry.isFile() && isSessionFile(entry.name) && !(entry.name.endsWith(".zst") && existsSync(path.slice(0, -4)))) yield relative(root, path);
  }
}

type SessionReader = { stream: AsyncGenerator<Buffer>; prefix: Buffer[] };

// Keep the decoded prefix for search so that reading the header never requires
// rewinding a compressed stream. A legacy header needs the entire bounded file.
async function sessionHeader({ stream, prefix }: SessionReader): Promise<JsonRecord | null> {
  let bytes = 0;
  let first: JsonRecord | undefined;
  while (true) {
    const { value, done } = await stream.next();
    if (!done) prefix.push(value);
    const newline = done ? 0 : value.indexOf(10);
    if (!first && newline >= 0) {
      if (bytes + newline > LINE_SIZE_LIMIT) return null;
      try { first = JSON.parse(Buffer.concat(prefix, bytes + newline).toString("utf8")); }
      catch { return null; }
      if (!first || !string(first.type)) return null;
      if (first.type === "session_meta") return first;
    }
    if (done) break;
    bytes += value.length;
    if (bytes > LINE_SIZE_LIMIT) return null;
  }

  // Later metadata may belong to a parent. Never trust a partial or ambiguous legacy file.
  const legacy = Buffer.concat(prefix, bytes).toString("utf8");
  for (const line of legacy.matchAll(/[^\n]+/g)) {
    if (line.index === 0) continue;
    try {
      const record = JSON.parse(line[0]);
      if (!string(record?.type) || record.type === "session_meta") return null;
    } catch { return null; }
  }
  return first ?? null;
}

function projectName(cwd: string) {
  return cwd ? basename(cwd) || cwd : "Unknown";
}

function sessionProvenance(payload: Record<string, unknown>): SessionProvenance {
  const threadSource = string(payload.thread_source);
  if (threadSource === "user") return "user";
  if (threadSource === "subagent") return "codex";
  if (threadSource.includes("automation")) return "automation";
  const source = object(payload.source);
  if (string(payload.parent_thread_id) || Object.keys(object(source.subagent)).length > 0) return "codex";
  return "unknown";
}

async function withSessionReader<T>(
  absolute: string, path: string, revision: string, signal: AbortSignal | undefined,
  read: (reader: SessionReader, getSummary: () => SessionSummary) => T | Promise<T>,
  frame?: ZstdFrameCheck,
): Promise<T> {
  signal?.throwIfAborted();
  const reader: SessionReader = { stream: sessionStream(absolute, signal, frame), prefix: [] };
  try {
    const cached = summaryCache.get(absolute, revision);
    const record = cached ? null : await sessionHeader(reader);
    // Warm selective searches can miss thousands of files with evicted summaries.
    let summary: SessionSummary | undefined;
    return await read(reader, () => summary ??= cached ? { ...cached, path } : cacheHeader(absolute, path, revision, record, signal));
  } finally { await reader.stream.return(undefined); }
}

async function summary(root: string, path: string, signal?: AbortSignal): Promise<SessionSummary> {
  const absolute = join(root, path);
  return withSessionReader(absolute, path, sessionFileRevision(absolute), signal, (_, getSummary) => getSummary());
}

function cacheHeader(absolutePath: string, path: string, revision: string, record: JsonRecord | null, signal?: AbortSignal) {
  const file = statSync(absolutePath);
  const payload = record?.type === "session_meta" ? object(record.payload) : {};
  const id = string(payload.id) || string(payload.session_id);
  const startedAt = timestamp(record?.timestamp, timestamp(payload.timestamp, NaN));
  const cwd = string(payload.cwd);
  const spawn = object(object(object(payload.source).subagent).thread_spawn);
  const parentThreadId = string(payload.parent_thread_id) || string(spawn.parent_thread_id);
  const result: SessionSummary = {
    id: id || basename(sessionFileKey(path), ".jsonl"),
    incompleteMetadata: !string(record?.type) || record?.type === "session_meta" && !id,
    path,
    filename: basename(path),
    startedAt: Number.isFinite(startedAt) ? startedAt : file.birthtimeMs || file.mtimeMs,
    estimatedStart: !id || !Number.isFinite(startedAt),
    modifiedAt: file.mtimeMs,
    size: file.size,
    cwd,
    project: projectName(cwd),
    source: string(payload.source) || "unknown",
    originator: string(payload.originator) || "unknown",
    provenance: sessionProvenance(payload),
    parentThreadId,
  };
  signal?.throwIfAborted();
  if (sessionFileRevision(absolutePath) === revision) summaryCache.set(absolutePath, revision, result, Buffer.byteLength(JSON.stringify(result)) + 128);
  return result;
}

function clipped(value: string, limit: number) {
  return value.length <= limit ? { value, truncated: false } : { value: `${value.slice(0, limit)}\n\n…`, truncated: true };
}

function completeUtf8PrefixLength(buffer: Buffer, bytes: number) {
  if (bytes === 0) return 0;
  let sequenceStart = bytes - 1;
  while (sequenceStart > 0 && (buffer[sequenceStart] & 0xc0) === 0x80) sequenceStart -= 1;
  const first = buffer[sequenceStart];
  const expected = first < 0x80 ? 1 : first >= 0xc2 && first <= 0xdf ? 2 : first <= 0xef ? 3 : first <= 0xf4 ? 4 : 1;
  return bytes - sequenceStart < expected ? sequenceStart : bytes;
}

export async function scanJsonl(
  path: string,
  byteLimit: number,
  visit: (record: JsonRecord, line: number) => void,
  options: { signal?: AbortSignal; onProgress?: (scannedBytes: number, totalBytes: number) => void; maxRecordBytes?: number } = {},
) {
  const fileSize = statSync(path).size;
  const stream = sessionStream(path, options.signal);
  const totalBytes = path.endsWith(".zst") ? 0 : fileSize;
  let scanLimitReached = false;
  let fragments: Buffer[] = [];
  let lineBytes = 0;
  let oversized = false;
  let scannedBytes = 0;
  let oversizedRecords = 0;
  let invalidRecords = 0;
  let lastProgress = 0;
  let line = 0;

  const append = (fragment: Buffer) => {
    if (oversized || fragment.length === 0) return;
    if (lineBytes + fragment.length > (options.maxRecordBytes ?? LINE_SIZE_LIMIT)) {
      fragments = [];
      lineBytes = 0;
      oversized = true;
      return;
    }
    fragments.push(fragment);
    lineBytes += fragment.length;
  };

  const finishLine = () => {
    line += 1;
    if (oversized) {
      oversizedRecords += 1;
    } else if (lineBytes > 0) {
      try {
        visit(JSON.parse(Buffer.concat(fragments, lineBytes).toString("utf8")) as JsonRecord, line);
      } catch {
        invalidRecords += 1;
      }
    }
    fragments = [];
    lineBytes = 0;
    oversized = false;
  };

  for await (const rawChunk of stream) {
    if (options.signal?.aborted) throw new DOMException("Session scan cancelled.", "AbortError");
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    const remaining = byteLimit - scannedBytes;
    if (remaining <= 0) { scanLimitReached = true; break; }
    const usable = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    scannedBytes += usable.length;
    let start = 0;
    for (let index = usable.indexOf(10); index >= 0; index = usable.indexOf(10, start)) {
      append(usable.subarray(start, index));
      finishLine();
      start = index + 1;
    }
    append(usable.subarray(start));
    if (scannedBytes - lastProgress >= PROGRESS_INTERVAL) {
      lastProgress = scannedBytes;
      options.onProgress?.(scannedBytes, totalBytes);
    }
    if (usable.length < chunk.length) { scanLimitReached = true; break; }
  }

  if (!scanLimitReached) {
    finishLine();
  }
  options.onProgress?.(scannedBytes, scanLimitReached ? totalBytes : scannedBytes);
  return {
    scannedBytes,
    oversizedRecords,
    invalidRecords,
    skippedLines: oversizedRecords + invalidRecords,
    scanLimitReached,
  };
}

function searchExcerpt(value: string, query: string) {
  const text = value.replace(/\s+/g, " ").trim();
  const index = text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (index < 0) return text.slice(0, 280);
  const start = Math.max(0, index - 100);
  const end = Math.min(text.length, index + query.length + 160);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

function conversationMessage(record: JsonRecord): { kind: "user" | "assistant"; text: string; phase?: string } | null {
  const payload = object(record.payload);
  const phase = string(payload.phase) || undefined;
  if (record.type === "event_msg" && (payload.type === "user_message" || payload.type === "agent_message")) {
    const text = string(payload.message);
    return text ? { kind: payload.type === "user_message" ? "user" : "assistant", text, phase } : null;
  }
  if (record.type !== "response_item" || payload.type !== "message" || (payload.role !== "user" && payload.role !== "assistant") || !Array.isArray(payload.content)) return null;

  const kinds = object(payload.internal_chat_message_metadata_passthrough).content_item_kinds;
  const text = payload.content.flatMap((value, index) => {
    const part = object(value);
    const kind = Array.isArray(kinds) ? string(kinds[index]) : "";
    // User-role records also carry injected workspace context, tagged separately from user input.
    if (payload.role === "user" && kind && kind !== "unknown" && !kind.startsWith("user.")) return [];
    return part.type === "input_text" || part.type === "output_text" ? [string(part.text)].filter(Boolean) : [];
  }).join("\n\n");
  return text ? { kind: payload.role, text, phase } : null;
}

function sessionSearchMatch(rawLine: string, line: number, query: string): SessionSearchMatch {
  try {
    const record = JSON.parse(rawLine) as JsonRecord;
    const recordType = string(record.type);
    const payload = object(record.payload);
    const payloadType = string(payload.type);
    const message = conversationMessage(record);
    if (message && message.text.toLocaleLowerCase().includes(query.toLocaleLowerCase())) return { line, kind: message.kind, excerpt: searchExcerpt(message.text, query) };
    if (recordType === "response_item" && (payloadType === "function_call" || payloadType === "custom_tool_call" || payloadType.endsWith("_call"))) {
      const detail = `${string(payload.name) || payloadType} ${string(payload.arguments) || string(payload.input)}`;
      return { line, kind: "tool", excerpt: searchExcerpt(detail, query) };
    }
    if (recordType === "session_meta") {
      const detail = [string(payload.id) || string(payload.session_id), string(payload.cwd), string(payload.source), string(payload.originator)].filter(Boolean).join(" · ");
      return { line, kind: "metadata", excerpt: searchExcerpt(detail, query) };
    }
  } catch {
    // A bounded excerpt may contain only part of a very large JSONL record.
  }
  const readable = rawLine.replaceAll("\\n", " ").replaceAll('\\"', '"').replace(/[{}[\]]/g, " ");
  return { line, kind: "raw", excerpt: searchExcerpt(readable, query) };
}

async function streamMatches({ stream, prefix }: SessionReader, query: string, collect: boolean, filter?: TrigramFilterBuilder) {
  const matches: SessionSearchMatch[] = [], decoder = new StringDecoder("utf8");
  const needle = query.toLocaleLowerCase();
  let line = 1, tail = "", excerpt = "", hits = 0, found = false;
  let sawLiteral = false;
  let record: string | null = "";
  const accept = (fragment: string, endOfLine: boolean) => {
    // Keep normal records intact for role detection. Oversized lines need only the matching excerpt.
    if (collect && record !== null) record = record.length + fragment.length <= LINE_SIZE_LIMIT ? record + fragment : null;
    if (!found) {
      const text = tail + fragment, folded = text.toLocaleLowerCase();
      filter?.add(folded);
      const index = folded.indexOf(needle);
      found = index >= 0;
      if (found) sawLiteral = true;
      if (found && collect) excerpt = text.slice(Math.max(0, index - 120), index + query.length + 160);
      tail = text.slice(-(query.length + 120));
    } else filter?.add(fragment.toLocaleLowerCase());
    if (endOfLine) {
      if (found) {
        if (collect) {
          const match = sessionSearchMatch(record ?? excerpt, line, query);
          if (match.excerpt) matches.push(match);
          hits = matches.length;
        } else hits++;
      }
      line++; tail = ""; excerpt = ""; record = ""; found = false;
    }
  };
  function consume(chunk: Buffer) {
    const parts = decoder.write(chunk).split("\n");
    for (let i = 0; i < parts.length; i++) {
      if (hits < EXCERPT_LIMIT) accept(parts[i], i < parts.length - 1);
      // The third excerpt can occur in the middle of the final decoded chunk.
      else if (filter) filter.add(parts[i].toLocaleLowerCase());
      else break;
    }
  }
  for (const chunk of prefix) consume(chunk);
  while (hits < EXCERPT_LIMIT) {
    const chunk = await stream.next();
    if (chunk.done) {
      accept(decoder.end(), true);
      return { matches, fullyRead: true, sawLiteral };
    }
    consume(chunk.value);
  }
  return { matches, fullyRead: false, sawLiteral };
}

// rg --json emits entire matching lines, including multi-megabyte tool output.
// Ask only for paths and use the same bounded excerpt reader for both formats.
function matchingPlainFiles(root: string, query: string, signal: AbortSignal, onUnreadable?: (path: string) => void): Promise<string[]> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("rg", ["--files-with-matches", "--null", "--fixed-strings", "--ignore-case", "--glob", "*.jsonl", "--", query, root], {
      stdio: ["ignore", "pipe", "pipe"], signal,
    });
    const paths: string[] = [];
    let pending = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      const files = (pending + chunk).split("\0");
      pending = files.pop() ?? "";
      for (const file of files) paths.push(relative(root, file));
    });
    // rg exits with 2 for individual read failures even when it found valid matches.
    const unreadable = new Set<string>();
    createInterface({ input: child.stderr }).on("line", line => {
      const file = line.match(/^rg: (.+\.jsonl): /)?.[1];
      if (file?.startsWith(root + sep)) unreadable.add(relative(root, file));
      else if (stderr.length < 20_000) stderr += line + "\n";
    });
    child.on("error", error => {
      const message = (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "Session search requires ripgrep (`rg`) on PATH."
        : error.message;
      reject(new SessionSearchError(message));
    });
    child.on("close", code => {
      if (code === 0 || code === 1 || (code === 2 && unreadable.size > 0 && !stderr)) {
        for (const path of unreadable) onUnreadable?.(path);
        resolvePromise(paths);
      } else reject(new SessionSearchError(stderr.trim() || `Session search exited with code ${code}.`));
    });
  });
}

export function codexSessionsRoot() {
  return process.env.CODEX_SESSIONS_DIRECTORY || join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
}

export class SessionRepository {
  readonly root: string;

  constructor(root = codexSessionsRoot()) {
    this.root = resolve(/* turbopackIgnore: true */ root);
  }

  async catalog(options: { refresh?: boolean; signal?: AbortSignal; allowPartial?: boolean; onBatch?: (count: number) => void } = {}): Promise<SessionCatalog> {
    options.signal?.throwIfAborted();
    const cached = sessionCatalogCache.get(this.root);
    if (cached && !options.refresh) return cached;

    const paths: string[] = [];
    const sessions: SessionSummary[] = [];
    const unreadable: string[] = [];
    const readBatch = async () => {
      const results = await Promise.allSettled(paths.map(path => summary(this.root, path, options.signal)));
      options.signal?.throwIfAborted();
      for (const [index, result] of results.entries()) {
        if (result.status === "fulfilled") sessions.push(result.value);
        else if (options.allowPartial) unreadable.push(paths[index]);
        else throw result.reason;
      }
      if (paths.length) options.onBatch?.(paths.length);
      paths.length = 0;
    };
    for await (const path of catalogPaths(this.root, options.signal)) {
      paths.push(path);
      if (paths.length === 8) await readBatch();
    }
    await readBatch();
    options.signal?.throwIfAborted();
    summaryCache.prune(this.root, new Set(sessions.map(session => join(this.root, session.path))));
    sessions.sort(newestFirst);
    const projects = new Map<string, { sessions: number; bytes: number }>();
    const { months, activeDays } = sessionCalendar(sessions);
    sessions.forEach((session) => {
      const project = projects.get(session.project) ?? { sessions: 0, bytes: 0 };
      project.sessions += 1; project.bytes += session.size; projects.set(session.project, project);
    });
    const catalog = {
      root: this.root,
      unreadable,
      indexedAt: Date.now(),
      sessions,
      totals: {
        sessions: sessions.length,
        bytes: sessions.reduce((total, session) => total + session.size, 0),
        projects: projects.size,
        activeDays,
      },
      months,
      topProjects: [...projects.entries()]
        .map(([project, values]) => ({ project, ...values }))
        .sort((left, right) => right.sessions - left.sessions || right.bytes - left.bytes || left.project.localeCompare(right.project))
        .slice(0, 20),
    };
    options.signal?.throwIfAborted();
    if (!unreadable.length) sessionCatalogCache.set(this.root, catalog);
    else sessionCatalogCache.delete(this.root);
    return catalog;
  }

  async search(query: string, options: { signal?: AbortSignal; onUnreadable?: (path: string) => void } = {}): Promise<SessionSearchResult[]> {
    options.signal?.throwIfAborted();
    const needle = query.trim();
    if (!needle || !existsSync(this.root)) return [];
    const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const results: SessionSearchResult[] = [];
    const priority = { user: 0, assistant: 1, tool: 2, metadata: 3, raw: 4 };
    const probe = searchProbe(needle);
    const ranked: SearchRank[] = [];
    const realRoot = realpathSync.native(this.root);
    const batchSize = 8;
    const remember = (absolute: string, revision: string, startedAt: number) => {
      searchRanks.set(absolute, revision, startedAt, Buffer.byteLength(absolute) + revision.length + 96);
    };
    const visit = async (path: string, phase: "rank" | "read") => {
      const { absolute, file } = this.sessionFile(path);
      const revision = revisionFromStat(file);
      const compressed = path.endsWith(".zst");
      const cached = compressed && probe ? cachedFilter(absolute, revision) : undefined;
      if (cached && probe && rulesOutMatch(cached, probe)) return;
      const knownStart = cached?.startedAt ?? searchRanks.get(absolute, revision);
      // A rank hit needs only the revision. Resolve ancestors before every
      // header or content read, including the later read of a ranked path.
      if (phase === "read" || knownStart === undefined) assertContained(absolute, realRoot);
      // Ripgrep already found the plain hits. Unverified compressed files must
      // still be scanned for read errors, even when their headers are cached.
      if (phase === "rank" && (knownStart !== undefined || !compressed)) {
        const startedAt = knownStart ?? (await summary(this.root, path, signal)).startedAt;
        if (knownStart === undefined) remember(absolute, revision, startedAt);
        ranked.push({ path, startedAt });
        return;
      }

      const frame = compressed ? new ZstdFrameCheck() : undefined;
      await withSessionReader(absolute, path, revision, signal, async (reader, getSummary) => {
        const startedAt = knownStart ?? getSummary().startedAt;
        const collect = canRank(results, { path, startedAt });
        const filter = compressed && probe && !cached ? new TrigramFilterBuilder(Number(file.size)) : undefined;
        const { matches, fullyRead, sawLiteral } = await streamMatches(reader, needle, collect, filter);
        const absent = fullyRead && !sawLiteral ? probe?.literal : undefined;
        if (compressed && (knownStart === undefined || filter || absent)) {
          // Probe only for cache admission. A failure beyond the third complete
          // hit must not discard the result or certify the compressed tail.
          const verified = fullyRead || await reader.stream.next().then(chunk => chunk.done, () => false);
          if (verified && frame?.verifiedSize === Number(file.size) && !signal.aborted && sessionFileRevision(absolute) === revision) {
            if (knownStart === undefined) remember(absolute, revision, startedAt);
            const bits = filter?.bits ?? cached?.bits;
            if (bits) saveFilter(absolute, revision, { bits, absent, startedAt });
          }
        }
        if (!matches.length) return;
        matches.sort((a, b) => priority[a.kind] - priority[b.kind] || a.line - b.line);
        insertRankedMatch(results, { ...getSummary(), matches });
      }, frame);
    };

    const batch = async (paths: string[], phase: "rank" | "read") => {
      signal.throwIfAborted();
      const outcomes = await Promise.allSettled(paths.map(path => visit(path, phase)));
      signal.throwIfAborted();
      outcomes.forEach((result, index) => {
        if (result.status === "rejected") options.onUnreadable?.(paths[index]);
      });
    };

    try {
      const paths = await matchingPlainFiles(this.root, needle, signal, options.onUnreadable);
      for await (const path of catalogPaths(this.root, signal)) {
        if (path.endsWith(".zst")) paths.push(path);
      }
      for (let i = 0; i < paths.length; i += batchSize) {
        // Warm rank lookups can otherwise starve the timeout and client disconnect.
        if (i % 128 === 0) await setImmediate();
        await batch(paths.slice(i, i + batchSize), "rank");
      }

      // Backfill rejected or empty candidates until no remaining path can enter the top 100.
      ranked.sort(newestFirst);
      for (let i = 0; i < ranked.length && canRank(results, ranked[i]);) {
        const next = ranked.slice(i, i + batchSize).filter((candidate, ahead) => canRank(results, candidate, ahead));
        await batch(next.map(candidate => candidate.path), "read");
        i += next.length;
      }
      signal.throwIfAborted();
    } catch (error) {
      options.signal?.throwIfAborted();
      if (timeout.aborted) throw new SessionSearchError("Session search exceeded 20 seconds. Try a more specific phrase.");
      throw error;
    }
    return results;
  }

  async rawPage(path: string, options: { offset?: number; byteLimit?: number; signal?: AbortSignal } = {}): Promise<RawSessionPage> {
    const absolutePath = this.resolveSessionPath(path);
    if (absolutePath.endsWith(".zst")) return this.compressedRawPage(absolutePath, options);
    const fileSize = statSync(absolutePath).size;
    const byteLimit = Math.min(512 * 1024, Math.max(64, Math.floor(options.byteLimit ?? 256 * 1024)));
    let offset = Math.min(fileSize, Math.max(0, Math.floor(options.offset ?? 0)));
    const descriptor = openSync(absolutePath, "r");
    let buffer = Buffer.alloc(0);
    let bytes = 0;
    let previousByte = 10;
    try {
      if (offset > 0 && offset < fileSize) {
        const probe = Buffer.alloc(Math.min(4, fileSize - offset));
        const probeBytes = readSync(descriptor, probe, 0, probe.length, offset);
        let skippedContinuationBytes = 0;
        while (skippedContinuationBytes < probeBytes && (probe[skippedContinuationBytes] & 0xc0) === 0x80) skippedContinuationBytes += 1;
        offset += skippedContinuationBytes;
      }
      buffer = Buffer.alloc(Math.min(byteLimit, fileSize - offset));
      bytes = buffer.length > 0 ? readSync(descriptor, buffer, 0, buffer.length, offset) : 0;
      bytes = completeUtf8PrefixLength(buffer, bytes);
      if (offset > 0) {
        const previous = Buffer.alloc(1);
        readSync(descriptor, previous, 0, 1, offset - 1);
        previousByte = previous[0];
      }
    } finally {
      closeSync(descriptor);
    }
    const nextOffset = offset + bytes < fileSize ? offset + bytes : null;
    return {
      path: relative(this.root, absolutePath),
      offset,
      bytes,
      byteLimit,
      fileSize,
      previousOffset: offset > 0 ? Math.max(0, offset - byteLimit) : null,
      nextOffset,
      startsMidLine: offset > 0 && previousByte !== 10,
      endsMidLine: nextOffset !== null && bytes > 0 && buffer[bytes - 1] !== 10,
      text: buffer.subarray(0, bytes).toString("utf8"),
    };
  }

  private async compressedRawPage(absolutePath: string, options: { offset?: number; byteLimit?: number; signal?: AbortSignal }): Promise<RawSessionPage> {
    const byteLimit = Math.min(512 * 1024, Math.max(64, Math.floor(options.byteLimit ?? 256 * 1024)));
    let offset = Math.max(0, Math.floor(options.offset ?? 0));
    const start = Math.max(0, offset - 1), end = offset + byteLimit + 4;
    const parts: Buffer[] = [];
    let fileSize = 0;
    for await (const chunk of sessionStream(absolutePath, options.signal)) {
      const buffer = Buffer.from(chunk), next = fileSize + buffer.length;
      if (next > start && fileSize < end) parts.push(buffer.subarray(Math.max(0, start - fileSize), Math.min(buffer.length, end - fileSize)));
      fileSize = next;
    }
    const buffer = Buffer.concat(parts);
    offset = Math.min(offset, fileSize);
    let local = offset > 0 && buffer.length ? 1 : 0;
    while (local < buffer.length && (buffer[local] & 0xc0) === 0x80) { local++; offset++; }
    const bytes = completeUtf8PrefixLength(buffer.subarray(local), Math.min(byteLimit, buffer.length - local));
    const nextOffset = offset + bytes < fileSize ? offset + bytes : null;
    return { path: relative(this.root, absolutePath), offset, bytes, byteLimit, fileSize,
      previousOffset: offset > 0 ? Math.max(0, offset - byteLimit) : null, nextOffset,
      startsMidLine: offset > 0 && local > 0 && buffer[local - 1] !== 10,
      endsMidLine: nextOffset !== null && bytes > 0 && buffer[local + bytes - 1] !== 10,
      text: buffer.subarray(local, local + bytes).toString("utf8") };
  }

  async read(path: string, signal?: AbortSignal): Promise<SessionDetail> {
    return this.inspect(path, DETAIL_SCAN_LIMIT, ENTRY_LIMIT, undefined, signal);
  }

  async scanFull(path: string, onUpdate?: (update: SessionScanUpdate) => void, signal?: AbortSignal): Promise<SessionDetail> {
    return this.inspect(path, Number.POSITIVE_INFINITY, FULL_ENTRY_LIMIT, onUpdate, signal);
  }

  private async inspect(
    path: string,
    byteLimit: number,
    entryLimit: number,
    onUpdate?: (update: SessionScanUpdate) => void,
    signal?: AbortSignal,
  ): Promise<SessionDetail> {
    const absolutePath = this.resolveSessionPath(path);
    const base = await summary(this.root, relative(this.root, absolutePath), signal);
    const entries: SessionEntry[] = [];
    const eventTypes = new Map<string, number>();
    let model = "unknown";
    let effort = "unknown";
    let events = 0;
    let userMessages = 0;
    let assistantMessages = 0;
    let toolCalls = 0;
    let firstTimestamp = base.startedAt;
    let lastTimestamp = base.startedAt;
    let entriesTruncated = false;
    let previousMessage: { source: string; kind: string; text: string; phase?: string; entry?: SessionEntry } | null = null;

    const flushMessage = () => {
      if (previousMessage?.entry) onUpdate?.({ type: "entry", entry: previousMessage.entry });
      previousMessage = null;
    };

    const addEntry = (entry: Omit<SessionEntry, "id">, emit = true) => {
      if (entries.length >= entryLimit) {
        entriesTruncated = true;
        return;
      }
      const identified = { ...entry, id: `${events}-${entries.length}` };
      entries.push(identified);
      if (emit) onUpdate?.({ type: "entry", entry: identified });
      return identified;
    };

    const scan = await scanJsonl(absolutePath, byteLimit, (record) => {
      events += 1;
      const recordType = string(record.type) || "unknown";
      const payload = object(record.payload);
      const payloadType = string(payload.type);
      const type = payloadType ? `${recordType}:${payloadType}` : recordType;
      eventTypes.set(type, (eventTypes.get(type) ?? 0) + 1);
      const at = timestamp(record.timestamp, base.startedAt);
      firstTimestamp = Math.min(firstTimestamp, at);
      lastTimestamp = Math.max(lastTimestamp, at);

      if (recordType === "turn_context") {
        model = string(payload.model) || model;
        effort = string(payload.effort) || effort;
      }
      if (recordType === "turn_context" || (recordType === "event_msg" && payloadType === "task_started")) flushMessage();
      const message = conversationMessage(record);
      if (message) {
        // Some archives mirror a message in both formats; repeated prompts remain separate.
        if (previousMessage && previousMessage.source !== recordType && previousMessage.kind === message.kind && previousMessage.text === message.text
          && (!previousMessage.phase || !message.phase || previousMessage.phase === message.phase)) {
          if (previousMessage.entry && message.phase) previousMessage.entry.phase = message.phase;
          flushMessage();
          return;
        }
        flushMessage();
        const text = clipped(message.text, ENTRY_TEXT_LIMIT);
        if (message.kind === "user") userMessages += 1; else assistantMessages += 1;
        // Hold one message so its mirrored record can supply phase before streaming it.
        const entry = addEntry({ timestamp: at, kind: message.kind, phase: message.phase, text: text.value, truncated: text.truncated || undefined }, false);
        previousMessage = { source: recordType, ...message, entry };
      }
      if (recordType === "response_item" && (payloadType === "function_call" || payloadType === "custom_tool_call" || payloadType.endsWith("_call"))) {
        flushMessage();
        toolCalls += 1;
        const rawDetail = string(payload.arguments) || string(payload.input);
        const detail = clipped(rawDetail, 1_200);
        addEntry({
          timestamp: at,
          kind: "tool",
          name: string(payload.name) || payloadType,
          detail: detail.value || undefined,
          truncated: detail.truncated || undefined,
        });
      }
    }, {
      signal,
      onProgress: (scannedBytes, totalBytes) => onUpdate?.({ type: "progress", scannedBytes, totalBytes }),
    });
    flushMessage();

    const firstUserMessage = entries.find((entry) => entry.kind === "user")?.text ?? "Untitled session";
    const title = firstUserMessage.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160) || "Untitled session";
    return {
      ...base,
      title,
      model,
      effort,
      entries,
      metrics: {
        events,
        userMessages,
        assistantMessages,
        toolCalls,
        durationMs: Math.max(0, lastTimestamp - firstTimestamp),
        scannedBytes: scan.scannedBytes,
        skippedLines: scan.skippedLines,
      },
      eventTypes: [...eventTypes.entries()]
        .map(([type, count]) => ({ type, count }))
        .sort((left, right) => right.count - left.count || left.type.localeCompare(right.type)),
      truncation: {
        scanLimitReached: scan.scanLimitReached,
        entryLimitReached: entriesTruncated,
        oversizedRecords: scan.oversizedRecords,
        invalidRecords: scan.invalidRecords,
      },
      truncated: scan.scanLimitReached || entriesTruncated || scan.skippedLines > 0,
    };
  }

  resolveSessionPath(path: string) {
    try {
      const { absolute } = this.sessionFile(path);
      assertContained(absolute, realpathSync.native(this.root));
      return absolute;
    } catch (error) {
      // Keep native lookup errors and absolute archive paths out of API responses.
      if (error instanceof SessionPathError) throw error;
      throw new SessionPathError("The requested session file does not exist.");
    }
  }

  private sessionFile(path: string) {
    const absolutePath = resolve(this.root, path);
    if (!absolutePath.startsWith(`${this.root}${sep}`) || !isSessionFile(absolutePath)) throw new SessionPathError();
    const file = lstatSync(absolutePath, { throwIfNoEntry: false, bigint: true });
    if (!file?.isFile()) throw new SessionPathError("The requested session file does not exist.");
    return { absolute: absolutePath, file };
  }
}

function assertContained(absolute: string, realRoot: string) {
  if (!realpathSync.native(absolute).startsWith(`${realRoot}${sep}`)) throw new SessionPathError();
}

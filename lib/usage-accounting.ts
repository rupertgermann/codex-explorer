import { TOKEN_FIELDS, emptyTokens, type Tokens, type UsageEvent } from "./usage-report.ts";

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function tokens(value: unknown): Tokens | null {
  const row = object(value);
  if (row.input_tokens == null && row.output_tokens == null && row.total_tokens == null) return null;
  const result = emptyTokens();
  for (const key of TOKEN_FIELDS) {
    const n = row[key] ?? 0;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) return null;
    result[key] = n;
  }
  if (row.total_tokens === undefined) result.total_tokens = result.input_tokens + result.output_tokens;
  return Number.isSafeInteger(result.total_tokens) ? result : null;
}

const sameTokens = (a: Tokens, b: Tokens) => TOKEN_FIELDS.every(key => a[key] === b[key]);
const validTokens = (usage: Tokens) => usage.total_tokens === usage.input_tokens + usage.output_tokens && usage.cached_input_tokens <= usage.input_tokens && usage.reasoning_output_tokens <= usage.output_tokens;
type CompactionRequest = {
  event: UsageEvent & { responseId: string }; threadUsage: Tokens | null; owned: boolean; rewritten?: boolean;
  coveringCounter: Pick<UsageEvent, "t" | "turn"> | null;
};

function coversRequest(request: CompactionRequest, delta: Tokens, total: Tokens) {
  return sameTokens(request.event.usage, delta) || request.threadUsage && sameTokens(request.threadUsage, total);
}

type Position = Omit<UsageEvent, "source" | "usage" | "responseId">;
type Reading = { source: string; t: number; total: Tokens };
type InitialCounter = { event: UsageEvent; total: Tokens; last: Tokens | null; pending?: CompactionRequest };
type Counter = UsageEvent | InitialCounter;

// A predecessor may be outside the period, or in a file scanned later.
function resumedIncrement({ event, total, last }: InitialCounter, history: Reading[]) {
  let latest: Reading | undefined;
  const earlier = (reading: Reading) => reading.source !== event.source && reading.t < event.t;
  for (const reading of history) {
    if (earlier(reading) && (!latest || reading.t >= latest.t)) latest = reading;
  }
  if (latest && sameTokens(latest.total, total)) return null;
  if (last && validTokens(last)) {
    const baseline = emptyTokens();
    for (const key of TOKEN_FIELDS) baseline[key] = total[key] - last[key];
    if (history.some(reading => earlier(reading) && sameTokens(reading.total, baseline))) return last;
  }
  return total;
}

/** One report consumes files in catalog order. Only repeated sessions need cross-file baselines. */
export function createUsageAccounting(since: number, until: number, repeatedSessions: ReadonlySet<string>) {
  const coverage = { invalidUsage: 0, undatedUsage: 0, duplicateEvents: 0 };
  const inRange = (t: number) => t >= since && t < until;
  const history = new Map<string, Reading[]>();
  const counters: Counter[] = [];
  const compactions = new Map<string, CompactionRequest>();
  const covered = new Set<string>();

  function beginFile(source: string) {
    const requests = new Map<string, CompactionRequest>();
    const markers = new Set<string>();
    const local: Counter[] = [];
    let pending: CompactionRequest | undefined;
    let previous: Tokens | null = null;
    let inheritedCounter: Tokens | null = null;

    function compacted(responseId: string, inherited?: unknown) {
      if (responseId) markers.add(responseId);
      if (!previous && inherited !== undefined) inheritedCounter = tokens(inherited);
    }

    function request(at: Position, responseId: string, rawUsage: unknown, threadUsage: unknown, owned: boolean) {
      const usage = tokens(rawUsage);
      if (!responseId || !usage || !validTokens(usage) || !usage.total_tokens || requests.has(responseId)) return;
      pending = { event: { ...at, usage, source, responseId }, threadUsage: tokens(threadUsage), owned, coveringCounter: null };
      requests.set(responseId, pending);
    }

    // A positive reading anchors activity even if later reconciliation excludes its tokens.
    function counter(at: Position, info: Record<string, unknown>, { owned, forked }: { owned: boolean; forked: boolean }) {
      const { t, sessionId } = at;
      const counter = object(info.total_token_usage);
      const total = tokens(counter);
      if (!total) {
        if (counter._present && inRange(t)) coverage.invalidUsage++;
        return false;
      }
      if (previous && sameTokens(previous, total)) return false;
      const initial = previous === null;
      const inherited = !owned || initial && inheritedCounter && sameTokens(inheritedCounter, total);
      // A fork's first lifetime counter can include unreported parent history.
      const first = initial && forked ? tokens(info.last_token_usage) : total;
      const impossibleFirst = initial && forked && !inherited && first &&
        (!validTokens(first) || TOKEN_FIELDS.some(key => first[key] > total[key]));
      const delta = emptyTokens();
      if (!inherited && first && !impossibleFirst) {
        for (const key of TOKEN_FIELDS) delta[key] = !previous || total.total_tokens < previous.total_tokens ? first[key] : total[key] - previous[key];
      }
      if (!validTokens(total) || TOKEN_FIELDS.some(k => delta[k] < 0) || !validTokens(delta)) {
        if (inRange(t)) coverage.invalidUsage++;
        return false;
      }
      // Only validated counters may establish a baseline here or in a resumed file.
      if (repeatedSessions.has(sessionId) && t < until) {
        const readings = history.get(sessionId) ?? [];
        readings.push({ source, t, total });
        history.set(sessionId, readings);
      }
      previous = total;
      if (impossibleFirst && inRange(t)) coverage.invalidUsage++;
      if (!inherited && !first && inRange(t)) coverage.undatedUsage++;
      if (!delta.total_tokens) return false;
      const possibleResume = initial && !forked && repeatedSessions.has(sessionId);
      if (pending && !possibleResume && coversRequest(pending, delta, total)) pending.coveringCounter ??= { t, turn: at.turn };
      if (inRange(t) || possibleResume && pending) {
        const event = { ...at, usage: delta, source };
        local.push(possibleResume ? { event, total, last: tokens(info.last_token_usage), pending } : event);
      }
      return true;
    }

    // Restored streams can restamp old counters. Actual turn bounds are known only at file end.
    function finish(dated: (event: Pick<UsageEvent, "t" | "turn">) => boolean) {
      for (const responseId of markers) {
        const request = requests.get(responseId);
        if (!request) continue;
        request.rewritten = !dated(request.event);
        if (request.coveringCounter && dated(request.coveringCounter)) covered.add(responseId);
        const prior = compactions.get(responseId);
        if (!prior || request.event.t < prior.event.t || request.event.t === prior.event.t && request.owned && !prior.owned) {
          compactions.set(responseId, request);
        }
      }
      let hasUsage = markers.size > 0;
      for (const item of local) {
        const event = "event" in item ? item.event : item;
        if (inRange(event.t)) hasUsage = true;
        if (!dated(event)) {
          if (inRange(event.t)) coverage.undatedUsage++;
          continue;
        }
        if ("event" in item && item.pending && !markers.has(item.pending.event.responseId)) item.pending = undefined;
        counters.push(item);
      }
      return hasUsage;
    }
    return { compacted, request, counter, finish };
  }

  function finish() {
    const events: UsageEvent[] = [];
    const occurrences = new Map<string, { source: string; count: number; kept: number }>();
    for (const item of counters) {
      const event = "event" in item ? item.event : item;
      if ("event" in item) {
        const increment = resumedIncrement(item, history.get(event.sessionId) ?? []);
        if (!increment) {
          if (inRange(event.t)) coverage.duplicateEvents++;
          continue;
        }
        event.usage = increment;
        // Only a normalized increment can cover an independent compaction.
        if (item.pending && coversRequest(item.pending, increment, item.total)) covered.add(item.pending.event.responseId);
      }
      if (!inRange(event.t)) continue;
      // Preserve the highest multiplicity across copies before sorting by time.
      if (repeatedSessions.has(event.sessionId)) {
        const key = JSON.stringify([event.sessionId, event.t, event.turn, event.usage]);
        const seen = occurrences.get(key) ?? { source: event.source, count: 0, kept: 0 };
        if (seen.source !== event.source) { seen.source = event.source; seen.count = 0; }
        occurrences.set(key, seen);
        if (++seen.count <= seen.kept) { coverage.duplicateEvents++; continue; }
        seen.kept = seen.count;
      }
      events.push(event);
    }
    for (const [responseId, request] of compactions) {
      if (!request.owned || covered.has(responseId) || !inRange(request.event.t)) continue;
      if (request.rewritten) { coverage.undatedUsage++; continue; }
      events.push(request.event);
    }
    return { events: events.sort((a, b) => a.t - b.t), coverage };
  }
  return { beginFile, finish };
}

"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Download, Loader2, Play, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { UsageChart, localInput } from "@/components/usage-chart";
import { analyzeQuota, buildUsageReport, csvText, dimensionKey, dimensionLabel, matchesUsage, perHour, quotaKey, sessionUsageBuckets, usageBuckets, usageRangeError, type UsageData, type UsageFilter, type UsageProgress } from "@/lib/usage-report";
import { formatBytes, formatDate, formatNumber } from "@/lib/utils";

const formatter = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });
const number = (n: number | null) => n === null ? "—" : formatter.format(n);
const fieldClass = "mt-1 block h-9 max-w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground";
const windowBatch = 240;
type Report = ReturnType<typeof buildUsageReport>;

function ModelTable({ rows }: { rows: Report["models"] }) {
  return <div className="overflow-x-auto" role="region" aria-label="Model, effort and speed totals" tabIndex={0}><table className="data-grid text-xs"><thead><tr>{["Model / effort / speed", "Sessions", "Tokens", "Cached input", "Output", "Reasoning", "Active hours", "Tokens / active h", "Uncached + output / h", "Requests / h", "Tokens / request", "Reasoning / request"].map(h => <th key={h} className="whitespace-nowrap">{h}</th>)}</tr></thead><tbody>{rows.map(m => <tr key={m.key}><td className="whitespace-nowrap font-medium">{dimensionLabel(m)}</td><td>{m.sessions}</td><td>{number(m.total_tokens)}</td><td>{number(m.cached_input_tokens)}</td><td>{number(m.output_tokens)}</td><td>{number(m.reasoning_output_tokens)}</td><td>{m.partial && "≈ "}{number(m.activeSeconds / 3600)}</td><td>{m.partial && "≈ "}{number(perHour(m.total_tokens, m.activeSeconds))}</td><td>{number(perHour(m.total_tokens - m.cached_input_tokens, m.activeSeconds))}</td><td>{number(perHour(m.requests, m.activeSeconds))}</td><td>{number(m.total_tokens / m.requests)}</td><td>{number(m.reasoning_output_tokens / m.requests)}</td></tr>)}</tbody></table></div>;
}

async function readReport(response: Response, onProgress: (progress: UsageProgress) => void): Promise<UsageData> {
  if (!response.ok || !response.headers.get("content-type")?.startsWith("application/x-ndjson")) {
    const body = await response.json();
    if (!response.ok) throw new Error(body.error ?? "Usage scan failed.");
    return body;
  }
  if (!response.body) throw new Error("Missing usage report stream.");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  // The final line can be hundreds of MB. Split only incoming chunks and join once.
  const parts: string[] = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error("The scan ended before the report arrived.");
    const lines = value.split("\n");
    for (let i = 0; i < lines.length - 1; i++) {
      parts.push(lines[i]);
      const message: UsageProgress | UsageData | { error: string } = JSON.parse(parts.join(""));
      parts.length = 0;
      if ("error" in message) throw new Error(message.error);
      if (!("phase" in message)) return message;
      onProgress(message);
    }
    parts.push(lines.at(-1)!);
  }
}

function scanStatus(progress: UsageProgress) {
  if (progress.phase === "scanning") {
    const bytes = progress.fileBytes ? ` · ${formatBytes(progress.fileBytes)} read in current file` : "";
    return `${number(progress.completed)} of ${number(progress.total)} files processed${bytes}`;
  }
  return progress.phase === "indexing" ? `Indexing sessions… ${number(progress.completed)} files checked`
    : `Saving report… ${number(progress.completed)} files processed`;
}

// Keep progress updates local so the previous report stays interactive during a scan.
function UsageHeader({ data, onReport }: { data: UsageData | null; onReport: (body: UsageData) => void }) {
  const [since, setSince] = useState(() => { const date = new Date(); date.setDate(date.getDate() - 7); date.setHours(0, 0, 0, 0); return localInput(date.getTime() / 1000); });
  const [until, setUntil] = useState(() => localInput(Math.ceil(Date.now() / 60000) * 60));
  const [progress, setProgress] = useState<UsageProgress | null>(null);
  const loading = progress !== null;
  const saving = progress?.phase === "saving";
  const [error, setError] = useState("");
  const [restoring, setRestoring] = useState(true);
  const request = useRef<AbortController | null>(null);
  const showReport = useCallback((body: UsageData) => {
    const error = usageRangeError(body.since, body.until);
    if (error) throw new Error(error);
    onReport(body);
    setSince(localInput(body.since)); setUntil(localInput(body.until));
  }, [onReport]);
  useEffect(() => {
    const controller = new AbortController(); request.current = controller;
    async function restore() {
      try {
        const response = await fetch("/api/usage", { cache: "no-store", signal: controller.signal });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error ?? "Could not load the saved usage report.");
        if (body && !controller.signal.aborted) showReport(body);
      } catch (reason) { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not load the saved usage report."); }
      finally { if (!controller.signal.aborted) setRestoring(false); }
    }
    void restore();
    return () => request.current?.abort();
  }, [showReport]);
  async function load(form: FormData) {
    const start = Date.parse(String(form.get("since"))), end = Date.parse(String(form.get("until")));
    const error = usageRangeError(start / 1000, end / 1000);
    if (error) { setError(error); return; }
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    setProgress({ phase: "indexing", completed: 0 }); setError("");
    try {
      const params = new URLSearchParams({ since: new Date(start).toISOString(), until: new Date(end).toISOString() });
      const response = await fetch(`/api/usage?${params}`, {
        method: "POST", headers: { Accept: "application/x-ndjson" }, cache: "no-store", signal: controller.signal,
      });
      const body = await readReport(response, update => { if (!controller.signal.aborted) setProgress(update); });
      if (!controller.signal.aborted) showReport(body);
    } catch (reason) { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not load usage."); }
    finally { if (request.current === controller) setProgress(null); }
  }

  return <>
    <header>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div><Badge variant="secondary">Read-only telemetry</Badge><h1 className="mt-1 text-2xl font-semibold tracking-tight sm:text-3xl">Usage report</h1></div>
        <form className="flex w-full max-w-full flex-wrap items-end gap-2 xl:w-auto" onSubmit={e => { e.preventDefault(); void load(new FormData(e.currentTarget)); }}>
      <label className="w-full min-w-0 text-xs font-medium text-muted-foreground sm:w-auto sm:flex-1 xl:flex-none">Report from<Input type="datetime-local" aria-label="Report from" className="mt-1 w-full max-w-full" disabled={loading || restoring} name="since" value={since} onChange={e => setSince(e.target.value)} required /></label>
      <label className="w-full min-w-0 text-xs font-medium text-muted-foreground sm:w-auto sm:flex-1 xl:flex-none">Report to<Input type="datetime-local" aria-label="Report to" className="mt-1 w-full max-w-full" disabled={loading || restoring} name="until" value={until} onChange={e => setUntil(e.target.value)} required /></label>
      <Button type="submit" className="w-full sm:w-auto" disabled={loading || restoring}>{loading || restoring ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}{restoring ? "Loading saved report…" : saving ? "Finishing report…" : loading ? "Reading telemetry…" : data ? "Regenerate report" : "Generate report"}</Button>
      {loading && !saving && <Button variant="outline" type="button" onClick={() => { request.current?.abort(); setProgress(null); }}>Cancel</Button>}
        </form>
      </div>
      <div className="mt-2 flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs leading-5 text-muted-foreground"><p>Tokens, active time and measured account quota across local and archived sessions.</p><p>Local time · exclusive end{data ? ` · Saved ${formatDate(data.generatedAt)}` : " · Saved on this device"}</p></div>
      {progress && <p role="status" className="mt-2 text-sm tabular-nums text-muted-foreground">{scanStatus(progress)}</p>}
    </header>
    {error && <p role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">{error}</p>}
    {!data && !loading && !restoring && !error && <div className="rounded-xl border border-dashed p-12 text-center text-sm text-muted-foreground">No saved report yet. Choose a period and generate the report. All recorded models, efforts and speeds are included by default.</div>}
  </>;
}

export function UsageWorkspace({ active = true }: { active?: boolean }) {
  const [data, setData] = useState<UsageData | null>(null);
  const [filter, setFilter] = useState<UsageFilter>({}), [query, setQuery] = useState("");
  const [bucket, setBucket] = useState("codex/10080"), [minimumMinutes, setMinimumMinutes] = useState(10);
  const [sessionId, setSessionId] = useState(""), [hours, setHours] = useState(6), [hideZeros, setHideZeros] = useState(false);
  const [windowLimit, setWindowLimit] = useState(windowBatch);
  const [exportKind, setExportKind] = useState("sessions");
  const onReport = useCallback((body: UsageData) => {
    setData(body); setSessionId(""); setFilter({}); setWindowLimit(windowBatch);
    const available = new Set(body.snapshots.map(quotaKey));
    setBucket(available.has("codex/10080") ? "codex/10080" : available.values().next().value ?? "codex/10080");
  }, []);
  const report = useMemo(() => data ? buildUsageReport(data, filter) : null, [data, filter]);
  const quota = useMemo(() => data ? analyzeQuota(data, bucket, minimumMinutes) : null, [data, bucket, minimumMinutes]);
  const options = useMemo(() => data ? {
    model: [...new Set(data.events.map(e => e.model))].sort(), effort: [...new Set(data.events.map(e => e.effort))].sort(),
    speed: [...new Set(data.events.map(e => e.speed))].sort(), quotas: [...new Set(data.snapshots.map(quotaKey))].sort(),
  } : null, [data]);
  const selected = report?.sessions.find(s => s.id === sessionId);
  const windows = useMemo(() => {
    if (!data || !report) return [];
    if (!selected) return hours === 1 ? report.hourly : report.sixHourly;
    return usageBuckets(report.events.filter(e => e.sessionId === selected.id), report.intervals.filter(i => i.sessionId === selected.id), data.sessions, data.since, data.until, hours)
      .filter(b => b.start < selected.end && b.end > selected.start || b.total_tokens > 0)
      .map(b => ({ ...b, start: Math.max(b.start, selected.start), end: Math.min(b.end, selected.end) }));
  }, [data, report, selected, hours]);
  const visibleWindows = hideZeros ? windows.filter(b => b.total_tokens) : windows;

  function download() {
    if (!data || !report || !quota) return;
    const iso = (t: number) => new Date(t * 1000).toISOString();
    const bucketRows = (rows: typeof windows) => rows.map(({ series, ...b }) => ({ ...b, start: iso(b.start), end: iso(b.end), tokensPerClockHour: perHour(b.total_tokens, b.end - b.start), series }));
    let rows: Record<string, unknown>[];
    switch (exportKind) {
      case "models": rows = report.models; break;
      case "session-models": rows = report.sessions.flatMap(s => s.models.map(m => ({ sessionId: s.id, title: s.title, ...m }))); break;
      case "hourly": rows = bucketRows(report.hourly); break;
      case "six-hourly": rows = bucketRows(report.sixHourly); break;
      case "session-hourly": case "session-six-hourly": rows = bucketRows(sessionUsageBuckets(data, report, exportKind === "session-hourly" ? 1 : 6)); break;
      case "token-events": rows = report.events.map(({ usage, t, ...e }) => ({ ...e, responseId: e.responseId ?? "", timestamp: iso(t), ...usage })); break;
      case "quota-snapshots": rows = data.snapshots.filter(s => quotaKey(s) === bucket).map(s => ({ ...s, t: iso(s.t), resetsAt: iso(s.resetsAt) })); break;
      case "quota-windows": rows = quota.windows.map(w => ({ ...w, start: iso(w.start), end: iso(w.end) })); break;
      case "quota-comparison": rows = quota.comparison.filter(r => matchesUsage(r, filter)); break;
      default: rows = report.sessions.map(({ models, sources, ...s }) => ({ ...s, start: iso(s.start), end: iso(s.end), tokensPerActiveHour: perHour(s.total_tokens, s.activeSeconds), tokensPerElapsedHour: perHour(s.total_tokens, s.end - s.start), models: models.map(dimensionLabel).join(" | "), sources: sources.join(" | ") }));
    }
    const url = URL.createObjectURL(new Blob([csvText(rows)], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a"); link.href = url; link.download = `usage-${exportKind}.csv`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const sessionRows = report?.sessions.filter(s => `${s.title} ${s.id} ${s.project}`.toLowerCase().includes(query.toLowerCase())) ?? [];
  return <div className="space-y-3">
    <UsageHeader data={data} onReport={onReport} />
    {data && report && quota && options && <>
      <div className="grid grid-cols-2 gap-3 rounded-xl border bg-card p-3 sm:grid-cols-4 sm:px-4">{(["model", "effort", "speed"] as const).map(key => <label key={key} className="min-w-0 text-xs font-medium capitalize">{key}<select aria-label={key[0].toUpperCase() + key.slice(1)} value={filter[key] ?? ""} className={`${fieldClass} w-full`} onChange={e => { setFilter({ ...filter, [key]: e.target.value }); setSessionId(""); }}><option value="">All {key === "speed" ? "speeds" : `${key}s`}</option>{options[key].map(value => <option key={value} value={value}>{value}</option>)}</select></label>)}
        <label className="min-w-0 text-xs font-medium">Quota bucket<select aria-label="Quota bucket" value={bucket} className={`${fieldClass} w-full`} onChange={e => setBucket(e.target.value)}>{options.quotas.length ? options.quotas.map(value => <option key={value} value={value}>{value.replace("/10080", " · weekly").replace("/300", " · 5 hours")}</option>) : <option value={bucket}>No quota readings</option>}</select></label>
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">{[
        ["Total tokens", formatNumber(report.summary.total_tokens), `${number(report.summary.total_tokens - report.summary.cached_input_tokens)} without cached input`],
        ["Sessions", number(report.sessions.length), `${report.sessions.filter(s => !s.parent).length} main · ${report.sessions.filter(s => s.parent).length} subagents`],
        ["Active session hours", `${report.summary.partial ? "≈ " : ""}${number(report.summary.activeSeconds / 3600)}`, `${number(report.summary.clockSeconds / 3600)} active clock hours (overlaps merged)`],
        ["Tokens / active hour", `${report.summary.partial ? "≈ " : ""}${formatNumber(perHour(report.summary.total_tokens, report.summary.activeSeconds))}`, `${formatNumber(perHour(report.summary.total_tokens, data.until - data.since))} per hour of the entire period`],
      ].map(([label, value, detail]) => <Card key={label}><CardContent className="p-3 sm:px-4"><p className="text-xs font-medium text-muted-foreground">{label}</p><p className="mt-2 text-2xl font-semibold tracking-tight tabular-nums sm:text-3xl" data-testid={label === "Total tokens" ? "usage-total" : undefined}>{value}</p><p className="mt-1 text-xs leading-5 text-muted-foreground">{detail}</p></CardContent></Card>)}</div>
      {report.events.length === 0 && <p role="status" className="rounded-lg border p-4 text-sm">No token usage matches this period and these filters.</p>}
      <UsageChart key={`${data.since}-${data.until}-${data.generatedAt}`} since={data.since} until={data.until} hours={report.hourly} models={report.models} series={quota.series} cycles={quota.cycles} />
      <Card><CardHeader><CardTitle>Sessions</CardTitle><CardDescription>Own tokens within the selected period and filters. Select a session to see its breakdown and time windows.</CardDescription><label className="relative mt-3 block max-w-md"><Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" /><Input id="usage-session-search" aria-label="Search report sessions" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search title, project or session ID" className="pl-9" /></label></CardHeader>
        {sessionRows.length === 0 ? <div role="status" className="p-5 pt-0 text-sm text-muted-foreground"><p>No sessions match {query ? `“${query}”` : "the current filters"}.</p>{query && <button onClick={() => { setQuery(""); document.getElementById("usage-session-search")?.focus(); }} className="mt-2 text-accent-foreground underline">Clear search</button>}</div> : <div className="max-h-[480px] overflow-auto" role="region" aria-label="Session usage" tabIndex={0}><table className="data-grid text-xs"><thead><tr>{["Session", "Role", "Tokens", "Active hours", "Tokens / active h", "Tokens / elapsed h"].map(h => <th key={h}>{h}</th>)}</tr></thead><tbody>{sessionRows.map(s => <tr key={s.id} className={sessionId === s.id ? "bg-accent" : undefined}><td><button aria-pressed={sessionId === s.id} className="text-left font-medium text-accent-foreground hover:underline" onClick={() => { setSessionId(s.id); requestAnimationFrame(() => document.getElementById("usage-session-details")?.focus()); }}>{s.title}</button><p className="mt-1 text-[11px] text-muted-foreground">{s.project} · {s.id}</p></td><td>{s.parent ? "Subagent" : "Main"}</td><td>{number(s.total_tokens)}</td><td>{s.partial && "≈ "}{number(s.activeSeconds / 3600)}</td><td>{s.partial && "≈ "}{number(perHour(s.total_tokens, s.activeSeconds))}</td><td>{number(perHour(s.total_tokens, s.end - s.start))}</td></tr>)}</tbody></table></div>}
      </Card>
      {selected && <Card id="usage-session-details" tabIndex={-1} className="scroll-mt-20"><CardHeader><div className="flex items-start justify-between gap-3"><CardTitle>{selected.title}</CardTitle><Button variant="ghost" size="sm" onClick={() => { setSessionId(""); document.getElementById("usage-session-search")?.focus(); }}>Clear selection</Button></div><CardDescription>{selected.id}{selected.parent && ` · Parent: ${selected.parent}`} · {formatDate(selected.start)} – {formatDate(selected.end)}{selected.partial && " · Incomplete activity boundaries; rates are approximate."}</CardDescription></CardHeader><ModelTable rows={selected.models} /><CardContent className="pt-3"><details className="text-xs"><summary className="cursor-pointer">Source files</summary>{selected.sources.map(source => <p key={source} className="mt-1 break-all font-mono">{source}</p>)}</details></CardContent></Card>}
      <Card><CardHeader><CardTitle>Model, effort and speed</CardTitle><CardDescription>A session can appear in multiple rows. Filters select the actual usage events, including changes within a session.</CardDescription></CardHeader><ModelTable rows={report.models} /></Card>
      <Card><CardHeader><CardTitle>Daily token consumption</CardTitle><CardDescription>Main sessions and subagents count their own usage once.</CardDescription></CardHeader><CardContent><div className="h-56 overflow-hidden" role="img" aria-label="Daily tokens split into main sessions and subagents">{active && <ResponsiveContainer width="100%" height="100%"><BarChart data={report.daily.map(b => ({ ...b, day: new Date(b.start * 1000).toLocaleDateString("en-GB", { month: "short", day: "numeric" }) }))}><CartesianGrid stroke="var(--chart-grid)" vertical={false} /><XAxis dataKey="day" fontSize={11} tick={{ fill: "var(--chart-axis)" }} axisLine={false} tickLine={false} /><YAxis tickFormatter={formatNumber} fontSize={11} tick={{ fill: "var(--chart-axis)" }} axisLine={false} tickLine={false} /><Tooltip formatter={value => number(Number(value))} cursor={{ fill: "var(--muted)" }} contentStyle={{ background: "var(--chart-tooltip)", color: "var(--foreground)", border: "1px solid var(--border)", borderRadius: 12 }} itemStyle={{ color: "var(--foreground)" }} /><Bar dataKey="rootTokens" name="Main sessions" fill="#818cf8" stackId="tokens" /><Bar dataKey="subagentTokens" name="Subagents" fill="#2dd4bf" stackId="tokens" /></BarChart></ResponsiveContainer>}</div><p className="mt-2 text-xs text-muted-foreground">Indigo: main sessions · Teal: subagents. Active time includes tools and waiting within a turn; pauses between turns are excluded. These rates are not model output speed.</p></CardContent></Card>
      <Card><CardHeader><CardTitle>Hourly and six-hour windows</CardTitle><div className="mt-2 flex flex-wrap items-end gap-3"><label className="min-w-0 max-w-full text-xs">Scope<select aria-label="Time window scope" className={fieldClass} value={selected?.id ?? ""} onChange={e => setSessionId(e.target.value)}><option value="">All selected sessions</option>{report.sessions.map(s => <option key={s.id} value={s.id}>{s.title}</option>)}</select></label><label className="text-xs">Window<select aria-label="Window size" className={fieldClass} value={hours} onChange={e => setHours(Number(e.target.value))}><option value={1}>1 hour</option><option value={6}>6 hours</option></select></label><label className="flex items-center gap-2 pb-2 text-xs"><input type="checkbox" checked={hideZeros} onChange={e => setHideZeros(e.target.checked)} />Hide empty windows</label></div></CardHeader><div className="max-h-80 overflow-auto" role="region" aria-label="Usage time windows" tabIndex={0}><table className="data-grid text-xs"><thead><tr>{["Window", "Tokens", "Cached input", "Output", "Main", "Subagents", "Tokens / clock h"].map(h => <th key={h}>{h}</th>)}</tr></thead><tbody>{visibleWindows.slice(0, windowLimit).map(b => <tr key={b.start}><td className="whitespace-nowrap">{formatDate(b.start)} – {formatDate(b.end)}</td><td>{number(b.total_tokens)}</td><td>{number(b.cached_input_tokens)}</td><td>{number(b.output_tokens)}</td><td>{number(b.rootTokens)}</td><td>{number(b.subagentTokens)}</td><td>{number(perHour(b.total_tokens, b.end - b.start))}</td></tr>)}</tbody></table>
        {visibleWindows.length > windowLimit && <Button variant="outline" className="m-2" onClick={() => setWindowLimit(limit => limit + windowBatch)}>Show more windows</Button>}
      </div></Card>
      <Card><CardHeader><CardTitle>Observed quota comparison</CardTitle><CardDescription>Only continuously isolated local activity with a constant model, effort and speed. Other devices and cloud activity remain unobserved.</CardDescription><label className="mt-3 block text-xs">Minimum window<select aria-label="Minimum quota window" className={fieldClass} value={minimumMinutes} onChange={e => setMinimumMinutes(Number(e.target.value))}>{[5, 10, 15, 30].map(n => <option key={n} value={n}>{n} minutes</option>)}</select></label></CardHeader><CardContent>
        {quota.comparison.filter(r => matchesUsage(r, filter)).length ? <div className="overflow-x-auto" role="region" aria-label="Isolated quota comparison" tabIndex={0}><table className="data-grid text-xs"><thead><tr>{["Model / effort / speed", "Windows / sessions", "Minutes", "Observed pp", "pp / hour", "Rounding sensitivity pp / h"].map(h => <th key={h}>{h}</th>)}</tr></thead><tbody>{quota.comparison.filter(r => matchesUsage(r, filter)).map(r => <tr key={dimensionKey(r)}><td className="whitespace-nowrap">{dimensionLabel(r)}</td><td>{r.windows} / {r.sessions}</td><td>{number(r.seconds / 60)}</td><td>{number(r.observedPp)}</td><td>{number(r.ppPerHour)}</td><td>{number(r.low)} – {number(r.high)}</td></tr>)}</tbody></table></div> : <p className="text-sm text-muted-foreground">No qualifying isolated windows. Quota consumption for these settings is unknown.</p>}
        <p className="mt-3 text-xs leading-5 text-muted-foreground">pp = percentage points. Zero change in a rounded reading does not mean free usage. Sensitivity assumes ±1 pp per window; it is not a confidence interval. These are partial observations, not a session bill or proof that one setting is cheaper.</p>
        <details className="mt-4 text-xs"><summary className="cursor-pointer font-medium">Measured windows and sessions</summary><div className="max-h-64 overflow-auto"><table className="data-grid text-xs"><thead><tr><th>Session / settings</th><th>From / to</th><th>Used %</th><th>pp / hour</th></tr></thead><tbody>{quota.selected.filter(w => w.dimensions && matchesUsage(w.dimensions, filter)).map((w, i) => <tr key={i}><td>{data.sessions.find(s => s.id === w.sessionId)?.title ?? w.sessionId}<p>{dimensionLabel(w.dimensions!)}</p></td><td>{formatDate(w.start)} – {formatDate(w.end)}</td><td>{w.startPercent} → {w.endPercent}</td><td>{number(perHour(w.observedPp, w.end - w.start))}</td></tr>)}</tbody></table></div></details>
      </CardContent></Card>
      <Card><CardHeader><CardTitle>Quota history</CardTitle><CardDescription>{number(quota.snapshots.length)} reliable readings · {quota.cycles.length} counter cycles · {number(quota.observedPp)} percentage points observed across cycles, account-wide.</CardDescription></CardHeader><CardContent><div className="overflow-x-auto" role="region" aria-label="Quota cycles" tabIndex={0}><table className="data-grid text-xs"><thead><tr><th>Cycle</th><th>First / last observation</th><th>Used %</th><th>Scheduled reset</th><th>Conflicting readings</th></tr></thead><tbody>{quota.cycles.map(c => <tr key={c.id}><td>{c.id}</td><td>{formatDate(c.start)} – {formatDate(c.end)}</td><td>{c.firstPercent} → {c.highPercent}</td><td>{formatDate(c.reset)}</td><td>{c.stale}</td></tr>)}</tbody></table></div><p className="mt-3 text-xs text-muted-foreground">Reset timestamps within 60 seconds form one cycle. Only new high-water marks count as increases. Cycle markers show the first observation of a new counter, not an inferred reset time.</p></CardContent></Card>
      <details className="rounded-xl border bg-card"><summary className="cursor-pointer p-5 text-sm font-semibold">Counting and data quality</summary><CardContent className="space-y-2 text-xs leading-5 text-muted-foreground"><p>Tokens = input + output. Cached input is part of input; reasoning is part of output. Token events are cumulative-counter deltas, with repeated snapshots ignored and counter resets starting a new segment. Includes {number(report.events.filter(e => e.responseId).length)} separately recorded compaction requests, matched by response ID and included once unless already covered by a cumulative counter. The report uses the recorded turn context and thread settings. Priority and fast count as fast. Default and normal count as normal. Historical ultrafast remains separate. Auto and missing tiers have unknown speed.</p><p>Parallel sessions add separate active session hours. Active clock hours merge overlap. Missing task boundaries are approximate (≈); no measurable duration produces no rate. Token and quota timestamps indicate when telemetry was recorded.</p><p>{data.coverage.scanned} of {data.coverage.files} files scanned · {data.coverage.duplicateEvents} duplicated usage events ignored · {data.coverage.skippedRecords} invalid/oversized records skipped · {data.coverage.invalidUsage} inconsistent usage events excluded · {data.coverage.missingTime} records without usable timestamps · {data.coverage.rewrittenSessions} files with shifted task timestamps; {data.coverage.undatedUsage} undatable usage events excluded. Their quota readings are excluded and their activity blocks quota attribution.</p><p>{data.events.filter(e => e.speed === "unknown").length} usage events have no known speed. Local telemetry does not establish complete remote usage or convert token counts into quota percentages.</p></CardContent></details>
      <Card><CardHeader><CardTitle>Export report data</CardTitle><CardDescription>Token CSVs follow the model, effort and speed filters. Quota snapshots and windows retain account-wide evidence. UTF-8, semicolon-separated; timestamps are UTC.</CardDescription></CardHeader><CardContent className="flex flex-wrap items-end gap-3"><label className="text-xs">Dataset<select aria-label="Export dataset" className={fieldClass} value={exportKind} onChange={e => setExportKind(e.target.value)}>{["sessions", "models", "session-models", "hourly", "six-hourly", "session-hourly", "session-six-hourly", "token-events", "quota-snapshots", "quota-windows", "quota-comparison"].map(value => <option key={value}>{value}</option>)}</select></label><Button variant="outline" onClick={download}><Download className="size-4" />Download CSV</Button></CardContent></Card>
    </>}
  </div>;
}

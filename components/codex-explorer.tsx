"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Brain,
  Braces,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Clock3,
  Code2,
  Coffee,
  Copy,
  Database,
  Download,
  FileCode2,
  HardDrive,
  Heart,
  Layers3,
  Loader2,
  Menu,
  MessageSquareText,
  Play,
  RefreshCw,
  Search,
  Table2,
  X,
} from "lucide-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { UnifiedSearch } from "@/components/unified-search";
import { AppearanceControl } from "@/components/appearance-control";
import { cn, formatBytes, formatDate, formatNumber } from "@/lib/utils";
import { type Workspace, WORKSPACE_COOKIE_NAME } from "@/lib/workspace";
import { csvText } from "@/lib/usage-report";
import type { DatabaseAnalysis, DatabaseInfo, JsonValue } from "@/lib/database";

const MemoryWorkspace = dynamic(() => import("@/components/memory-workspace").then(module => module.MemoryWorkspace), { loading: () => <LoadingState label="Opening Memory…" /> });
const SessionWorkspace = dynamic(() => import("@/components/session-workspace").then(module => module.SessionWorkspace), { loading: () => <LoadingState label="Opening sessions…" /> });
const UsageWorkspace = dynamic(() => import("@/components/usage-workspace").then(module => module.UsageWorkspace), { loading: () => <LoadingState label="Opening usage report…" /> });

type Row = Record<string, JsonValue>;
type Tab = "overview" | "browser" | "query" | "schema";

const PIE_COLORS = ["#6264ef", "#7e80f5", "#9ca0fb", "#b9bcff", "#4fc3a1", "#f4b860", "#ed7b84", "#8ba4bd"];
const WORKSPACES = [
  { id: "search", label: "Search everything", short: "Search", icon: Search },
  { id: "memory", label: "Markdown memory", short: "Memory", icon: Brain },
  { id: "sessions", label: "Session archive", short: "Sessions", icon: MessageSquareText },
  { id: "usage", label: "Usage report", short: "Usage", icon: BarChart3 },
  { id: "databases", label: "SQLite databases", short: "Databases", icon: Database },
] as const;

function databaseAccent(name: string) {
  if (name.includes("log")) return "bg-violet-100 text-violet-700 dark:bg-violet-950/70 dark:text-violet-300";
  if (name.includes("memor")) return "bg-cyan-100 text-cyan-700 dark:bg-cyan-950/70 dark:text-cyan-300";
  if (name.includes("state")) return "bg-amber-100 text-amber-700 dark:bg-amber-950/70 dark:text-amber-200";
  if (name.includes("goal")) return "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300";
  if (name.includes("queue")) return "bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-300";
  return "bg-muted text-muted-foreground";
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "Request failed.");
  return body as T;
}

function EmptyState({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex min-h-64 flex-col items-center justify-center rounded-xl border border-dashed bg-muted/25 px-6 text-center">
      <Database className="mb-3 size-8 text-muted-foreground/60" />
      <p className="font-medium">{title}</p>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">{description}</p>
    </div>
  );
}

function LoadingState({ label = "Reading database" }: { label?: string }) {
  return <div role="status" className="flex min-h-64 items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" />{label}</div>;
}

function MetricCard({ label, value, detail, icon: Icon }: { label: string; value: string; detail: string; icon: typeof Database }) {
  return (
    <Card>
      <CardContent className="p-5">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground">{label}</p>
            <p className="mt-2 text-2xl font-semibold tracking-[-0.03em]">{value}</p>
            <p className="mt-1 text-xs text-muted-foreground">{detail}</p>
          </div>
          <span className="rounded-lg bg-accent p-2 text-accent-foreground"><Icon className="size-4" /></span>
        </div>
      </CardContent>
    </Card>
  );
}

function WorkspaceFooter() {
  return (
    <div className="mt-3 shrink-0 space-y-2 border-t pt-2 lg:mt-0 lg:px-3 lg:pb-3">
      <nav aria-label="Support Codex Explorer" className="flex flex-wrap items-center justify-center gap-x-4 text-xs font-medium text-muted-foreground">
        <a href="https://www.patreon.com/rupertgermann" target="_blank" rel="noopener noreferrer" className="flex min-h-9 items-center gap-1 hover:text-foreground lg:min-h-6">
          <Heart aria-hidden="true" className="size-3.5" /> Patreon
        </a>
        <a href="https://buymeacoffee.com/rupertgermann" target="_blank" rel="noopener noreferrer" className="flex min-h-9 items-center gap-1 hover:text-foreground lg:min-h-6">
          <Coffee aria-hidden="true" className="size-3.5" /> Buy Me a Coffee
        </a>
      </nav>
      <AppearanceControl />
    </div>
  );
}

function Sidebar({ databases, selectedId, onSelect, filter, setFilter, workspace, onWorkspaceChange }: { databases: DatabaseInfo[]; selectedId: string; onSelect: (id: string) => void; filter: string; setFilter: (value: string) => void; workspace: Workspace; onWorkspaceChange: (workspace: Workspace) => void }) {
  const groups = useMemo(() => {
    const map = new Map<string, DatabaseInfo[]>();
    databases.filter((database) => `${database.name} ${database.relativePath}`.toLowerCase().includes(filter.toLowerCase())).forEach((database) => {
      map.set(database.group, [...(map.get(database.group) ?? []), database]);
    });
    return [...map.entries()];
  }, [databases, filter]);

  return (
    <aside className="aurora-sidebar desktop-sidebar fixed inset-y-0 left-0 z-30 flex w-[232px] flex-col border-r [@media(width>1680px)]:w-[290px]">
      <div className="flex h-[76px] shrink-0 items-center gap-3 border-b px-4">
        <div className="aurora-logo grid size-9 shrink-0 place-items-center rounded-xl text-white"><Layers3 className="size-5" /></div>
        <div><p className="text-sm font-semibold tracking-tight">Codex Explorer</p><p className="mt-0.5 text-[11px] text-muted-foreground">Private · on this device</p></div>
      </div>
      <nav aria-label="Workspaces" className="shrink-0 space-y-1 border-b p-3">
        {WORKSPACES.map(item => <button key={item.id} onClick={() => onWorkspaceChange(item.id)} aria-current={workspace === item.id ? "page" : undefined} className={cn("flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-[13px] font-medium transition-colors", workspace === item.id ? "bg-[var(--sidebar-active)] text-[var(--sidebar-active-text)]" : "text-muted-foreground hover:bg-muted hover:text-foreground")}><item.icon className="size-4 shrink-0" /><span className="flex-1 text-left">{item.label}</span>{item.id === "search" && <kbd aria-hidden="true" className="rounded border px-1 text-[10px] text-muted-foreground">⌘K</kbd>}</button>)}
      </nav>
      {workspace === "databases" && <div className="px-4 py-4">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input aria-label="Find a database" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Find a store…" className="pl-9 text-xs" />
        </div>
      </div>}
      {workspace === "databases" ? <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-3 pb-5">
        {groups.length === 0 && filter && <div className="p-3 text-sm text-muted-foreground"><p>No databases match “{filter}”.</p><button onClick={() => setFilter("")} className="mt-2 text-accent-foreground underline">Clear filter</button></div>}
        {groups.map(([group, items]) => (
          <div key={group} className="mb-5">
            <p className="mb-2 px-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">{group}</p>
            <div className="space-y-1">
              {items.map((database) => (
                <button key={database.id} aria-current={selectedId === database.id ? "true" : undefined} title={database.relativePath} onClick={() => onSelect(database.id)} className={cn("group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors", selectedId === database.id ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground")}>
                  <span className={cn("grid size-8 shrink-0 place-items-center rounded-lg", selectedId === database.id ? "bg-primary text-primary-foreground" : "bg-muted")}><Database className="size-3.5" /></span>
                  <span className="min-w-0 flex-1"><span className="block truncate text-xs font-medium">{database.name}</span><span className="mt-0.5 block truncate text-[10px] text-muted-foreground">{formatBytes(database.size)} · {database.tables.length} tables</span></span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </div> : <div id="module-sidebar" className="min-h-0 flex-1" />}
      <WorkspaceFooter />
    </aside>
  );
}

function Overview({ database, onBrowse, active }: { database: DatabaseInfo; active: boolean; onBrowse: (table: string) => void }) {
  const [analysis, setAnalysis] = useState<DatabaseAnalysis | null>(null);
  const [error, setError] = useState("");
  const [renderedAt] = useState(() => Date.now());
  useEffect(() => {
    const controller = new AbortController();
    fetchJson<DatabaseAnalysis>(`/api/analysis?database=${encodeURIComponent(database.id)}`, { signal: controller.signal }).then(data => { if (!controller.signal.aborted) setAnalysis(data); }).catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
    return () => controller.abort();
  }, [database.id]);
  if (error) return <EmptyState title="Analysis unavailable" description={error} />;
  if (!analysis) return <LoadingState label="Calculating overview" />;
  const largest = database.tables.filter(table => table.allocatedBytes !== null).sort((a, b) => (b.allocatedBytes ?? 0) - (a.allocatedBytes ?? 0))[0];

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard label="Database size" value={formatBytes(analysis.metrics.size)} detail={`${database.journalMode.toUpperCase()} journal mode`} icon={HardDrive} />
        <MetricCard label="Tables" value={formatNumber(analysis.metrics.tables)} detail={`${database.tables.reduce((sum, table) => sum + table.indexes.length, 0)} indexes discovered`} icon={Table2} />
        <MetricCard label="Estimated rows" value={formatNumber(analysis.metrics.rows)} detail="Exact for small stores, estimated for large" icon={BarChart3} />
        <MetricCard label="Last changed" value={new Intl.RelativeTimeFormat("en", { numeric: "auto" }).format(Math.round((analysis.metrics.modifiedAt - renderedAt) / 3_600_000), "hour")} detail={formatDate(analysis.metrics.modifiedAt)} icon={Clock3} />
      </div>
      <div className="grid gap-5 xl:grid-cols-[1.65fr_1fr]">
        <Card>
          <CardHeader className="flex-row items-start justify-between">
            <div><CardTitle>{analysis.storageOnly ? "Table storage" : "Activity signal"}</CardTitle><CardDescription className="mt-1">{analysis.storageOnly ? "Allocated bytes per table" : "Recorded activity in this store"}</CardDescription></div>
            <Badge variant="secondary"><Activity className="size-3" />Snapshot</Badge>
          </CardHeader>
          <CardContent>
            <div className="h-72">
              {!analysis.activity?.length ? (
                <p className="grid h-full place-items-center text-sm text-muted-foreground" role={analysis.activity === null ? "alert" : undefined}>
                  {analysis.activity === null ? "Could not read activity for this store." : analysis.storageOnly ? "Storage details unavailable." : "No recorded activity in this period."}
                </p>
              ) : active && <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={analysis.activity} margin={{ left: -16, right: 12, top: 12, bottom: 0 }}>
                  <defs><linearGradient id="areaFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#6366f1" stopOpacity={0.28} /><stop offset="100%" stopColor="#6366f1" stopOpacity={0.015} /></linearGradient></defs>
                  <CartesianGrid stroke="var(--chart-grid)" vertical={false} />
                  <XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fill: "var(--chart-axis)", fontSize: 11 }} minTickGap={22} />
                  <YAxis axisLine={false} tickLine={false} tick={{ fill: "var(--chart-axis)", fontSize: 11 }} allowDecimals={false} />
                  <Tooltip contentStyle={{ borderRadius: 10, borderColor: "var(--border)", background: "var(--chart-tooltip)", color: "var(--foreground)", boxShadow: "0 10px 28px rgba(20,30,50,.10)", fontSize: 12 }} />
                  <Area type="monotone" dataKey="value" stroke="#6366f1" strokeWidth={2} fill="url(#areaFill)" />
                </AreaChart>
              </ResponsiveContainer>}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Composition</CardTitle><CardDescription>{analysis.storageOnly ? (database.rowCountsEstimated ? "Estimated rows by table" : "Rows by table") : "Dominant record groups"}</CardDescription></CardHeader>
          <CardContent>
            {!analysis.breakdown?.length ? (
              <p className="grid h-40 place-items-center text-sm text-muted-foreground" role={analysis.breakdown === null ? "alert" : undefined}>
                {analysis.breakdown === null ? "Could not read the breakdown for this store." : "No records to group."}
              </p>
            ) : <div className="grid grid-cols-[150px_1fr] items-center gap-2">
              <div className="h-40">
                {active && <ResponsiveContainer width="100%" height="100%"><PieChart><Pie data={analysis.breakdown} dataKey="value" nameKey="name" innerRadius={43} outerRadius={66} paddingAngle={2} stroke="none">{analysis.breakdown.map((entry, index) => <Cell key={`${entry.name}-${index}`} fill={PIE_COLORS[index % PIE_COLORS.length]} />)}</Pie><Tooltip contentStyle={{ borderRadius: 10, borderColor: "var(--border)", background: "var(--chart-tooltip)", color: "var(--foreground)", fontSize: 12 }} /></PieChart></ResponsiveContainer>}
              </div>
              <div className="space-y-2">{analysis.breakdown.slice(0, 6).map((entry, index) => <div key={entry.name} className="flex items-center justify-between gap-3 text-xs"><span className="flex min-w-0 items-center gap-2"><i className="size-2 shrink-0 rounded-full" style={{ background: PIE_COLORS[index % PIE_COLORS.length] }} /><span className="truncate text-muted-foreground">{entry.name || "unknown"}</span></span><span className="font-semibold tabular-nums">{formatNumber(entry.value)}</span></div>)}</div>
            </div>}
            <p className="mt-4 rounded-lg bg-muted/70 p-3 text-xs leading-5 text-muted-foreground">{analysis.insight}</p>
          </CardContent>
        </Card>
      </div>
      <Card>
        <CardHeader className="flex-row items-center justify-between"><div><CardTitle>Table inventory</CardTitle><CardDescription className="mt-1">Schema shape, records, and allocated pages</CardDescription></div>{largest && <Badge variant="outline">Largest: {largest.name}</Badge>}</CardHeader>
        <CardContent className="px-0 pb-0">
          <div className="overflow-x-auto"><table className="data-grid text-xs"><thead><tr className="text-muted-foreground"><th>Table</th><th>Columns</th><th>Indexes</th><th>{database.rowCountsEstimated ? "Estimated rows" : "Rows"}</th><th>Allocated</th><th className="w-[26%]">Share</th></tr></thead><tbody>{database.tables.map((table) => <tr key={table.name}><td><button onClick={() => onBrowse(table.name)} className="font-mono font-medium text-accent-foreground underline decoration-ring/40 underline-offset-4 hover:decoration-current">{table.name}</button></td><td>{table.columns.length}</td><td>{table.indexes.length}</td><td className="tabular-nums">{formatNumber(table.rowEstimate)}</td><td>{table.allocatedBytes == null ? "—" : formatBytes(table.allocatedBytes)}</td><td><div className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-indigo-500" style={{ width: `${Math.max(2, ((table.allocatedBytes ?? 0) / Math.max(1, database.size)) * 100)}%` }} /></div></td></tr>)}</tbody></table></div>
        </CardContent>
      </Card>
    </div>
  );
}

function displayCell(value: JsonValue, column: string) {
  if (value == null) return <span className="italic text-muted-foreground">null</span>;
  if (typeof value === "number" && /(^ts$|_at$|_at_ms$)/i.test(column) && !/nanos|bytes|count|used/i.test(column)) return <span title={String(value)}>{formatDate(value)}</span>;
  if (typeof value === "boolean") return value ? "true" : "false";
  const text = String(value);
  return <span title={text.length > 80 ? text : undefined}>{text.length > 100 ? `${text.slice(0, 100)}…` : text}</span>;
}

function prettyValue(value: JsonValue) {
  if (typeof value !== "string") return String(value);
  if (/^-?\d+$/.test(value)) return value; // SQLite integers can exceed JavaScript number precision.
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
}

type TablePage = { rows: Row[]; total: number | null; hasMore: boolean };

function TableBrowser({ database, selectedTable, onSelect }: { database: DatabaseInfo; selectedTable?: string; onSelect: (name: string) => void }) {
  const table = database.tables.find(table => table.name === selectedTable)
    ?? database.tables.find(table => !table.name.startsWith("_"))
    ?? database.tables[0];
  const tableName = table?.name ?? "";
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState("");
  const [direction, setDirection] = useState<"asc" | "desc">("desc");
  const [selectedRow, setSelectedRow] = useState<Row | null>(null);
  const rowTrigger = useRef<HTMLButtonElement | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<(TablePage & { url: string; error?: string }) | null>(null);
  const columns = table?.columns ?? [];
  const sortedColumn = sort || columns.find(column => column.pk)?.name || columns[0]?.name || "";
  const pageSize = 50;
  const url = `/api/table?${new URLSearchParams({ database: database.id, table: tableName, page: String(page), pageSize: String(pageSize), search, direction, sort: sortedColumn, refresh: String(refresh) })}`;
  const loading = result?.url !== url;
  const rows = loading ? [] : result.rows;
  const total = loading ? null : result.total;
  const error = loading ? "" : result.error;

  useEffect(() => {
    if (!tableName) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchJson<TablePage>(url, { signal: controller.signal })
        .then(data => { if (!controller.signal.aborted) setResult({ url, ...data }); })
        .catch(reason => { if (!controller.signal.aborted) setResult({ url, rows: [], total: null, hasMore: false, error: reason.message }); });
    }, search ? 250 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [url, search, tableName]);

  function changeSort(column: string) {
    setDirection(sortedColumn === column && direction === "asc" ? "desc" : "asc");
    setSort(column); setPage(1);
  }

  if (!table) return <EmptyState title="No tables yet" description="This database does not contain any readable tables." />;
  const pages = total == null ? null : Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="space-y-4">
      <Card><CardContent className="flex flex-col gap-3 p-4 xl:flex-row xl:items-center">
        <label className="flex min-w-0 flex-1 items-center gap-3 text-xs font-medium">Table
          <select aria-label="Choose table" value={tableName} onChange={event => onSelect(event.target.value)} className="h-9 min-w-0 flex-1 rounded-lg border bg-background px-3 font-mono text-xs">
            {database.tables.map(table => <option key={table.name} value={table.name}>{table.name} ({formatNumber(table.rowEstimate)} {database.rowCountsEstimated ? "estimated rows" : "rows"})</option>)}
          </select>
        </label>
        <div className="relative w-full xl:w-72"><Search className="absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" /><Input aria-label="Search table rows" value={search} onChange={event => { setSearch(event.target.value); setPage(1); }} className="pl-9 pr-9" placeholder="Search every column…" />{search && <button aria-label="Clear table search" onClick={() => { setSearch(""); setPage(1); }} className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground"><X className="size-3.5" /></button>}</div>
      </CardContent></Card>
      <Card className="min-w-0 overflow-hidden" aria-busy={loading}>
        <div className="flex items-center justify-between gap-2 border-b px-4 py-3"><div className="flex min-w-0 items-center gap-2"><Table2 className="size-4 shrink-0 text-indigo-500" /><span className="truncate font-mono text-sm font-semibold">{tableName}</span></div><Button variant="ghost" size="icon" onClick={() => setRefresh(value => value + 1)} disabled={loading} aria-label="Refresh table"><RefreshCw className="size-4" /></Button></div>
        {error ? <div role="alert"><EmptyState title="Could not read table" description={error} /></div> : loading ? <LoadingState /> : rows.length === 0 ? <EmptyState title={search ? "No matching rows" : "This table is empty"} description={search ? "Try a broader term or clear the search." : "There are no records to display."} /> : (
          <div className="scrollbar-thin max-h-[590px] overflow-auto" role="region" aria-label={`${tableName} records`} tabIndex={0}><table className="data-grid text-xs"><thead><tr><th><span className="sr-only">Details</span></th>{columns.map(column => <th key={column.name} aria-sort={sortedColumn === column.name ? direction === "asc" ? "ascending" : "descending" : "none"}><button onClick={() => changeSort(column.name)} className="flex items-center gap-1.5 whitespace-nowrap font-medium text-muted-foreground hover:text-foreground">{column.name}{column.pk > 0 && <span className="rounded bg-amber-100 px-1 text-[8px] font-bold text-amber-700 dark:bg-amber-950 dark:text-amber-200">PK</span>}{sortedColumn === column.name && (direction === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}</button></th>)}</tr></thead><tbody>{rows.map((row, rowIndex) => <tr key={rowIndex} onClick={event => { rowTrigger.current = event.currentTarget.querySelector("button"); setSelectedRow(row); }} className="cursor-pointer"><td><button aria-label={`Open row ${(page - 1) * pageSize + rowIndex + 1} details`} onClick={() => setSelectedRow(row)} className="rounded p-1 text-accent-foreground hover:bg-accent"><ChevronRight className="size-4" /></button></td>{columns.map(column => <td key={column.name} className={cn("max-w-[360px] overflow-hidden text-ellipsis whitespace-nowrap", /id|path|json|body|summary|message|sql/i.test(column.name) && "font-mono text-[11px]")}>{displayCell(row[column.name], column.name)}</td>)}</tr>)}</tbody></table></div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3 text-xs text-muted-foreground"><span role="status" aria-label="Table rows">{loading ? "Loading rows…" : error ? "Rows unavailable" : rows.length === 0 ? "0 rows" : `${((page - 1) * pageSize + 1).toLocaleString()}–${((page - 1) * pageSize + rows.length).toLocaleString()}${total == null ? " rows" : ` of ${formatNumber(total)}`}`}</span><div className="flex items-center gap-2"><Button variant="outline" size="icon" aria-label="Previous table page" disabled={loading || page === 1} onClick={() => setPage(value => value - 1)}><ChevronLeft className="size-4" /></Button><span className="min-w-16 text-center">Page {page}{pages ? ` / ${pages}` : ""}</span><Button variant="outline" size="icon" aria-label="Next table page" disabled={loading || !result.hasMore} onClick={() => setPage(value => value + 1)}><ChevronRight className="size-4" /></Button></div></div>
      </Card>
      <Dialog open={selectedRow !== null} onOpenChange={open => !open && setSelectedRow(null)}><DialogContent onCloseAutoFocus={event => { event.preventDefault(); rowTrigger.current?.focus(); }}><DialogHeader><DialogTitle>Row details</DialogTitle><DialogDescription>{tableName} · all values from the selected record</DialogDescription></DialogHeader>{selectedRow && <div className="space-y-3">{Object.entries(selectedRow).map(([key, value]) => <div key={key} className="grid gap-1 rounded-lg border bg-muted/20 p-3 sm:grid-cols-[150px_1fr]"><span className="break-all font-mono text-xs font-semibold text-muted-foreground">{key}</span><pre className="min-w-0 whitespace-pre-wrap break-all font-mono text-xs leading-5">{prettyValue(value)}</pre></div>)}</div>}</DialogContent></Dialog>
    </div>
  );
}

function queryPresets(database: DatabaseInfo) {
  const hasColumns = (table: string, names: string[]) => names.every(name => database.tables.find(entry => entry.name === table)?.columns.some(column => column.name === name));
  if (hasColumns("logs", ["ts", "ts_nanos", "level", "target", "feedback_log_body", "thread_id"])) return [
    { label: "Recent errors", sql: "SELECT datetime(ts, 'unixepoch', 'localtime') AS time, level, target, feedback_log_body, thread_id\nFROM logs\nWHERE level IN ('ERROR', 'WARN')\nORDER BY ts DESC, ts_nanos DESC\nLIMIT 100" },
    { label: "Top targets · 24h", sql: "SELECT target, COUNT(*) AS events\nFROM logs\nWHERE ts >= unixepoch('now', '-24 hours')\nGROUP BY target\nORDER BY events DESC\nLIMIT 25" },
  ];
  if (hasColumns("threads", ["title", "cwd", "model", "reasoning_effort", "tokens_used", "updated_at_ms", "updated_at"])) return [
    { label: "Recent threads", sql: "SELECT title, cwd, model, reasoning_effort, tokens_used, datetime(COALESCE(updated_at_ms, updated_at * 1000) / 1000, 'unixepoch', 'localtime') AS updated\nFROM threads\nORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC\nLIMIT 100" },
    { label: "Tokens by project", sql: "SELECT cwd, COUNT(*) AS threads, SUM(tokens_used) AS tokens\nFROM threads\nGROUP BY cwd\nORDER BY tokens DESC\nLIMIT 25" },
  ];
  if (hasColumns("stage1_outputs", ["thread_id", "rollout_slug", "usage_count", "last_usage", "selected_for_phase2"])) return [{ label: "Used memories", sql: "SELECT thread_id, rollout_slug, usage_count, datetime(last_usage, 'unixepoch', 'localtime') AS last_used, selected_for_phase2\nFROM stage1_outputs\nWHERE COALESCE(usage_count, 0) > 0\nORDER BY usage_count DESC, last_usage DESC\nLIMIT 100" }];
  const table = database.tables.find((entry) => !entry.name.startsWith("_")) ?? database.tables[0];
  return table ? [{ label: `Preview ${table.name}`, sql: `SELECT * FROM "${table.name.replaceAll('"', '""')}" LIMIT 100` }] : [];
}

function QueryLab({ database }: { database: DatabaseInfo }) {
  const presets = useMemo(() => queryPresets(database), [database]);
  const [sql, setSql] = useState(presets[0]?.sql ?? "SELECT 1 AS ready");
  const [rows, setRows] = useState<Row[]>([]);
  const [columns, setColumns] = useState<string[]>([]);
  const [duration, setDuration] = useState<number | null>(null);
  const [limited, setLimited] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState("");
  async function runQuery() {
    if (loading || !sql.trim()) return;
    setLoading(true); setError(""); setCopyError(""); setDuration(null); setLimited(false);
    try {
      const result = await fetchJson<{ rows: Row[]; columns: string[]; durationMs: number; limited: boolean }>("/api/query", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ databaseId: database.id, sql }) });
      setRows(result.rows); setColumns(result.columns); setDuration(result.durationMs); setLimited(result.limited);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Query failed."); setRows([]); setColumns([]); }
    finally { setLoading(false); }
  }

  function exportCsv() {
    const url = URL.createObjectURL(new Blob([csvText(rows)], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a"); link.href = url; link.download = `${database.name}-query.csv`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <div className="grid gap-5 xl:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]">
      <Card className="overflow-hidden">
        <div className="flex items-center justify-between border-b bg-[var(--code-background)] px-4 py-3 text-white"><div className="flex items-center gap-2 text-sm font-medium"><Code2 className="size-4 text-indigo-300" />SQL editor</div><Badge className="border-white/10 bg-white/10 text-slate-300">Read-only queries</Badge></div>
        <div className="border-b bg-[var(--code-background)] p-3"><div className="flex flex-wrap gap-2">{presets.map((preset) => <button key={preset.label} onClick={() => setSql(preset.sql)} className="rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] text-slate-400 hover:border-indigo-400/40 hover:text-white">{preset.label}</button>)}</div></div>
        <textarea aria-label="SQL query" value={sql} onChange={(event) => setSql(event.target.value)} onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); void runQuery(); } }} spellCheck={false} className="code-field min-h-[260px] sm:min-h-[390px] w-full resize-y bg-[var(--code-background)] p-5 font-mono text-[13px] leading-6 text-slate-200 outline-none placeholder:text-slate-600" />
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 bg-[var(--code-background)] p-3"><span className="text-[11px] text-slate-400">⌘ / Ctrl + Enter · up to 500 rows</span><div className="flex gap-2"><Button variant="ghost" size="sm" className="text-slate-400 hover:bg-white/10 hover:text-white" onClick={async () => { setCopyError(""); try { await navigator.clipboard.writeText(sql); setCopied(true); setTimeout(() => setCopied(false), 1200); } catch { setCopyError("Could not copy. Select the query and copy it manually."); } }}>{copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}{copied ? "Copied" : "Copy"}</Button><Button size="sm" onClick={runQuery} disabled={loading || !sql.trim()}>{loading ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5 fill-current" />}Run query</Button></div></div>
        {copyError && <p role="alert" className="border-t bg-destructive/10 p-3 text-xs text-destructive">{copyError}</p>}
      </Card>
      <Card className="min-w-0 overflow-hidden">
        <div className="flex h-[53px] items-center justify-between border-b px-4"><div className="flex items-center gap-2"><Braces className="size-4 text-indigo-500" /><span className="text-sm font-semibold">Results</span>{duration != null && <Badge variant="secondary">{duration.toFixed(1)} ms</Badge>}{limited && <Badge variant="warning">limited</Badge>}</div>{rows.length > 0 && <Button variant="outline" size="sm" onClick={exportCsv}><Download className="size-3.5" />CSV</Button>}</div>
        {loading ? <LoadingState label="Running query…" /> : error ? <div role="alert" className="m-4 rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive"><p className="font-semibold">Query could not complete</p><p className="mt-1 font-mono text-xs leading-5">{error}</p></div> : columns.length === 0 ? <EmptyState title="Ready for a query" description="Choose a template or write a SELECT statement, then press Run query." /> : rows.length === 0 ? <EmptyState title="No rows returned" description="The query completed successfully but the result set is empty." /> : <div role="region" aria-label="Query results" tabIndex={0} className="scrollbar-thin max-h-[600px] overflow-auto"><table className="data-grid text-xs"><thead><tr>{columns.map((column) => <th key={column} className="whitespace-nowrap font-mono font-medium text-muted-foreground">{column}</th>)}</tr></thead><tbody>{rows.map((row, index) => <tr key={index}>{columns.map((column) => <td key={column} className="max-w-[300px] overflow-hidden text-ellipsis whitespace-nowrap font-mono text-[11px]">{displayCell(row[column], column)}</td>)}</tr>)}</tbody></table></div>}
      </Card>
    </div>
  );
}

function SchemaView({ database }: { database: DatabaseInfo }) {
  const edges = database.tables.flatMap((table) => table.foreignKeys.map((fk) => ({ from: table.name, column: fk.from, to: fk.table, target: fk.to })));
  return (
    <div className="grid gap-5 xl:grid-cols-[1fr_320px]">
      <div className="space-y-4">{database.tables.map((table) => <Card key={table.name} className="overflow-hidden"><details open={database.tables.length <= 5}><summary className="flex cursor-pointer list-none items-center justify-between p-4 hover:bg-muted/30"><span className="flex items-center gap-3"><span className={cn("grid size-9 place-items-center rounded-lg", databaseAccent(database.name))}><Table2 className="size-4" /></span><span><span className="block font-mono text-sm font-semibold">{table.name}</span><span className="text-xs text-muted-foreground">{table.columns.length} columns · {table.indexes.length} indexes · {formatNumber(table.rowEstimate)} {database.rowCountsEstimated ? "estimated rows" : "rows"}</span></span></span><ChevronRight className="size-4 text-muted-foreground" /></summary><div className="border-t"><div className="overflow-x-auto"><table className="data-grid text-xs"><thead><tr><th>Column</th><th>Type</th><th>Constraints</th><th>Default</th></tr></thead><tbody>{table.columns.map((column) => <tr key={column.name}><td className="font-mono font-medium">{column.name}</td><td><Badge variant="secondary">{column.type || "ANY"}</Badge></td><td><div className="flex gap-1">{column.pk > 0 && <Badge variant="warning">primary key</Badge>}{column.notnull > 0 && <Badge variant="outline">not null</Badge>}{table.foreignKeys.some((fk) => fk.from === column.name) && <Badge variant="success">foreign key</Badge>}</div></td><td className="font-mono text-muted-foreground">{column.dflt_value ?? "—"}</td></tr>)}</tbody></table></div>{table.sql && <pre className="overflow-x-auto border-t bg-[var(--code-background)] p-4 font-mono text-[11px] leading-5 text-[var(--code-foreground)]">{table.sql}</pre>}</div></details></Card>)}</div>
      <div className="space-y-5">
        <Card><CardHeader><CardTitle className="flex items-center gap-2"><CircleDot className="size-4 text-indigo-500" />Relationships</CardTitle><CardDescription>Declared foreign-key edges</CardDescription></CardHeader><CardContent>{edges.length ? <div className="space-y-3">{edges.map((edge, index) => <div key={`${edge.from}-${edge.column}-${index}`} className="rounded-lg border bg-muted/20 p-3 font-mono text-[11px]"><p className="font-semibold text-accent-foreground">{edge.from}.{edge.column}</p><p className="my-1 text-muted-foreground">↓ references</p><p className="font-semibold">{edge.to}.{edge.target}</p></div>)}</div> : <p className="text-sm leading-6 text-muted-foreground">No explicit foreign keys are declared. Relationships may still exist by naming convention.</p>}</CardContent></Card>
        <Card><CardHeader><CardTitle>Database details</CardTitle></CardHeader><CardContent className="space-y-3 text-xs"><div><p className="text-muted-foreground">Absolute path</p><p className="mt-1 break-all font-mono leading-5">{database.path}</p></div><div className="grid grid-cols-2 gap-3"><div><p className="text-muted-foreground">Journal</p><p className="mt-1 font-semibold uppercase">{database.journalMode}</p></div><div><p className="text-muted-foreground">Modified</p><p className="mt-1 font-semibold">{formatDate(database.modifiedAt)}</p></div></div></CardContent></Card>
      </div>
    </div>
  );
}

export function CodexExplorer({ initialWorkspace }: { initialWorkspace: Workspace }) {
  const [workspace, setWorkspace] = useState(initialWorkspace);
  const [databases, setDatabases] = useState<DatabaseInfo[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [tab, setTab] = useState<Tab>("overview");
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [mobileMenu, setMobileMenu] = useState(false);
  const mobileMenuButton = useRef<HTMLButtonElement>(null);
  const [memoryTarget, setMemoryTarget] = useState<{ path: string; key: number }>();
  const [sessionTarget, setSessionTarget] = useState<{ path: string; query: string; key: number }>();
  const [memoryDirty, setMemoryDirty] = useState(false);
  const [mountedWorkspaces, setMountedWorkspaces] = useState<Workspace[]>([initialWorkspace]);
  const [mountedTabs, setMountedTabs] = useState<Tab[]>(["overview"]);
  const [tableTarget, setTableTarget] = useState<string>();

  const selectWorkspace = useCallback((next: Workspace) => {
    if (next !== workspace && workspace === "memory" && memoryDirty && !window.confirm("Discard the unsaved changes in this memory file?")) return;
    setMountedWorkspaces(current => [...new Set([...current.filter(item => !(item === "memory" && workspace === "memory" && memoryDirty && next !== workspace)), next])]);
    setWorkspace(next);
    document.cookie = `${WORKSPACE_COOKIE_NAME}=${next}; Path=/; Max-Age=31536000; SameSite=Lax`;
    setMobileMenu(false);
    if (next !== workspace) window.scrollTo({ top: 0 });
    requestAnimationFrame(() => (next === "search" ? document.getElementById("global-search") : document.getElementById("main-content"))?.focus({ preventScroll: true }));
  }, [memoryDirty, workspace]);

  function selectTab(next: Tab) {
    setTab(next);
    setMountedTabs(current => [...new Set([...current, next])]);
  }

  useEffect(() => {
    const openSearch = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === "k") {
        event.preventDefault();
        if (document.querySelector('[role="dialog"]')) return;
        selectWorkspace("search");
      }
    };
    window.addEventListener("keydown", openSearch);
    return () => window.removeEventListener("keydown", openSearch);
  }, [selectWorkspace]);

  const loadCatalog = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const data = await fetchJson<{ databases: DatabaseInfo[] }>("/api/catalog");
      setDatabases(data.databases);
      setSelectedId((current) => data.databases.some((database) => database.id === current) ? current : data.databases[0]?.id ?? "");
      setRefreshKey((value) => value + 1);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not scan Codex databases."); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => {
    fetchJson<{ databases: DatabaseInfo[] }>("/api/catalog")
      .then((data) => {
        setDatabases(data.databases);
        setSelectedId(data.databases[0]?.id ?? "");
      })
      .catch((reason) => setError(reason instanceof Error ? reason.message : "Could not scan Codex databases."))
      .finally(() => setLoading(false));
  }, []);
  const database = databases.find((candidate) => candidate.id === selectedId);
  const tabs: { id: Tab; label: string; icon: typeof Database }[] = [
    { id: "overview", label: "Overview", icon: BarChart3 },
    { id: "browser", label: "Table browser", icon: Table2 },
    { id: "query", label: "Query lab", icon: Code2 },
    { id: "schema", label: "Schema", icon: FileCode2 },
  ];

  return (
    <div className="min-h-screen">
      <a href="#main-content" className="skip-link">Skip to content</a>
      <Sidebar databases={databases} selectedId={selectedId} onSelect={(id) => { setSelectedId(id); selectTab("overview"); setTableTarget(undefined); }} filter={filter} setFilter={setFilter} workspace={workspace} onWorkspaceChange={selectWorkspace} />
      <main id="main-content" tabIndex={-1} className="min-h-screen min-w-0 focus-visible:outline-none lg:ml-[232px] [@media(width>1680px)]:ml-[290px]" onKeyDown={event => { if (event.key === "Escape" && mobileMenu) { setMobileMenu(false); mobileMenuButton.current?.focus(); } }}>
        <div className="sticky top-0 z-30 border-b bg-background/95 px-4 py-3 backdrop-blur sm:px-6 lg:hidden">
          <div className="flex items-center justify-between gap-3"><span className="flex items-center gap-2 text-sm font-semibold"><Layers3 className="size-5 text-primary" />Codex Explorer</span><Button ref={mobileMenuButton} variant="outline" size="sm" aria-label="Choose workspace" aria-expanded={mobileMenu} aria-controls="mobile-workspaces" onClick={() => setMobileMenu(value => !value)}>{mobileMenu ? <X className="size-4" /> : <Menu className="size-4" />}{WORKSPACES.find(item => item.id === workspace)?.short}</Button></div>
          {mobileMenu && <div id="mobile-workspaces">
            <nav aria-label="Workspaces" className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-5">{WORKSPACES.map(item => <Button key={item.id} aria-label={item.id === "search" ? "Search" : item.label} aria-current={workspace === item.id ? "page" : undefined} variant={workspace === item.id ? "default" : "outline"} className="justify-start" onClick={() => selectWorkspace(item.id)}><item.icon className="size-4" />{item.short}</Button>)}</nav>
            <WorkspaceFooter />
          </div>}
        </div>
        <div className="mx-auto max-w-[1680px] px-4 py-6 sm:px-6 lg:p-7">
          {mountedWorkspaces.includes("search") && <div hidden={workspace !== "search"}><UnifiedSearch active={workspace === "search"} databases={databases} catalogError={error} onOpenMemory={path => { setMemoryTarget({ path, key: Date.now() }); selectWorkspace("memory"); }} onOpenSession={(path, query) => { setSessionTarget({ path, query, key: Date.now() }); selectWorkspace("sessions"); }} onOpenDatabase={id => { setSelectedId(id); setTableTarget(undefined); selectTab("schema"); selectWorkspace("databases"); }} /></div>}
          {mountedWorkspaces.includes("memory") && <div hidden={workspace !== "memory"}><MemoryWorkspace key={memoryTarget?.key} active={workspace === "memory"} initialPath={memoryTarget?.path} onDirtyChange={setMemoryDirty} /></div>}
          {mountedWorkspaces.includes("sessions") && <div hidden={workspace !== "sessions"}><SessionWorkspace key={sessionTarget?.key} active={workspace === "sessions"} initialPath={sessionTarget?.path} initialQuery={sessionTarget?.query} /></div>}
          {mountedWorkspaces.includes("usage") && <div hidden={workspace !== "usage"}><UsageWorkspace active={workspace === "usage"} /></div>}
          {mountedWorkspaces.includes("databases") && <div hidden={workspace !== "databases"}>
            {error ? <div role="alert" className="space-y-3"><EmptyState title="Could not open Codex data" description={error} /><Button variant="outline" onClick={loadCatalog} disabled={loading}>Try again</Button></div> : !database ? loading ? <LoadingState label="Discovering SQLite stores" /> : <div className="space-y-3"><h1 className="text-2xl font-semibold">SQLite databases</h1><EmptyState title="No SQLite databases found" description="Codex stores will appear here once they are available in your configured Codex home." /><Button variant="outline" onClick={loadCatalog}>Refresh database catalog</Button></div> : <>
            <label className="mb-4 block text-xs font-medium lg:hidden">Database<select aria-label="Choose database" value={selectedId} onChange={event => { setSelectedId(event.target.value); setTableTarget(undefined); }} className="mt-1 h-10 w-full rounded-lg border bg-card px-3 text-sm">{databases.map(item => <option key={item.id} value={item.id}>{item.group} / {item.name}</option>)}</select></label>
            <div className="mb-6 space-y-4"><div className="flex flex-col items-start justify-between gap-3 sm:flex-row"><div className="min-w-0"><div className="mb-2 flex flex-wrap items-center gap-2"><Badge variant="secondary">{database.group}</Badge><span className="text-xs text-muted-foreground">Updated {formatDate(database.modifiedAt)}</span></div><h1 className="text-2xl font-semibold tracking-[-0.035em] sm:text-3xl">{database.name}</h1><p className="mt-1 max-w-2xl text-sm text-muted-foreground">Explore records, inspect schema, and analyze this local Codex store without changing it.</p></div><Button variant="outline" size="sm" className="shrink-0" onClick={loadCatalog} disabled={loading} aria-label="Refresh database catalog"><RefreshCw className={cn("size-3.5", loading && "animate-spin")} />Refresh</Button></div><div className="flex w-fit max-w-full flex-wrap gap-1 rounded-xl border bg-card p-1 shadow-sm">{tabs.map((item) => <button key={item.id} aria-pressed={tab === item.id} onClick={() => selectTab(item.id)} className={cn("flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-3 text-xs font-medium transition", tab === item.id ? "bg-accent text-accent-foreground shadow-sm" : "text-muted-foreground hover:bg-muted hover:text-foreground")}><item.icon className="size-3.5" />{item.label}</button>)}</div></div>
            {mountedTabs.includes("overview") && <div hidden={tab !== "overview"}><Overview key={`${database.id}-${refreshKey}`} active={workspace === "databases" && tab === "overview"} database={database} onBrowse={table => { setTableTarget(table); selectTab("browser"); }} /></div>}
            {mountedTabs.includes("browser") && <div hidden={tab !== "browser"}><TableBrowser key={`${database.id}-${tableTarget}-${refreshKey}`} database={database} selectedTable={tableTarget} onSelect={setTableTarget} /></div>}
            {mountedTabs.includes("query") && <div hidden={tab !== "query"}><QueryLab key={database.id} database={database} /></div>}
            {mountedTabs.includes("schema") && <div hidden={tab !== "schema"}><SchemaView database={database} /></div>}
            </>}
          </div>}

        </div>
      </main>
    </div>
  );
}

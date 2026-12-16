# Codex Explorer

A private, local Next.js workspace for exploring Codex data under `~/.codex`: SQLite databases, Markdown Memory, active and archived session telemetry, and JSONL conversation history. Search across sources, edit and forget Memories with explicit confirmation, inspect session thread trees, and generate persistent token and account-quota reports with interactive charts and CSV exports.

> **Runs on your machine, against your data.** No telemetry is sent and no external service is used. Browsing is read-only; Memory changes require explicit confirmation. Reports and backups stay local.

Support Codex Explorer on [Patreon](https://www.patreon.com/rupertgermann) or [Buy Me a Coffee](https://buymeacoffee.com/rupertgermann).

## What it does

Five workspaces share responsive navigation, with module-specific controls in the desktop sidebar and collapsible file/session browsers on mobile. Search is the starting workspace. Your selected workspace is remembered across reloads, and open documents, filters, chart ranges, and SQL drafts stay in place when switching workspaces. Leaving an unsaved Memory edit requires confirmation.

The Aurora Studio appearance supports **Light**, **Dark**, and **System** in the sidebar or mobile workspace menu. System follows your device by default; an explicit choice is remembered in this browser and applied before the page appears.

### Search everything

- Opens with **⌘K** on macOS or **Ctrl+K** elsewhere
- Searches Markdown Memory, complete session contents, and database schemas in one submitted search
- Shows line-level context and highlighted matches, then opens the matching Memory document, session, or database schema in place
- Displays results as each source finishes. Cancellation stops the session scan and keeps the results already found
- Keeps the query and results when switching workspaces; reports source-specific failures without hiding successful results
- Searches database, table, column, type, and index metadata, not database row contents; use the table browser or Query lab for records

### SQLite databases

![SQLite overview showing database size, table and row counts, thread activity, and a breakdown by model](docs/images/sqlite_1.png)

- Discovers SQLite stores in `~/.codex` and `~/.codex/sqlite`
- Adapts to schema changes through live table, column, index, and foreign-key discovery
- Adds focused analytics for logs, threads, memories, goals, and automations
- Opens tables directly from the inventory, with pagination, literal text search, sorting, and keyboard-accessible row details. In stores of 200 MiB or more, totals are estimates. The next page is available whenever the query finds another row
- Runs guarded `SELECT`, `WITH`, and `EXPLAIN QUERY PLAN` statements
- Offers query templates for the discovered columns, with a generic preview for older schemas
- Exports query results to spreadsheet-safe, UTF-8, semicolon-separated CSV

### Markdown memory

- Discovers Markdown under the configured Memory root and flags a second local store when present
- Shows compact corpus and directory counts alongside the file browser
- Counts all matches and shows up to two distinct matching lines per file
- Edits Markdown with a GFM preview, **⌘S** / **Ctrl+S** to save, confirmed discard, stale-revision detection, and atomic replacement
- Previews and applies one confirmed Memory Forget plan, with affected-section review, confirmation of uncertain source matches, verified external backups, runtime rollback, a delete tombstone, and manual resurfacing checks
- Previews and applies **Forget project…** for one directory and its descendants, with exact directory confirmation, removal of matching active Memory database rows, verified external backups, coordinated Markdown/SQLite rollback, retained shared Memories, and a verified result
- Inspects dependencies before deleting one explicitly confirmed orphaned non-core Memory file, with revision revalidation and a verified external backup

Both Forget previews follow surviving references through rollout summaries, raw Memory threads and ad-hoc notes. A protected source stays intact. If it contains a targeted Memory, the preview identifies the reference and blocks Apply. Project Forget also checks recorded changes of working directory in matching sessions. Independently documented copies in other projects remain in place.

See the [Memory Forget user guide](docs/memory-forgetting.md) for the individual-Memory and project workflows, recovery behavior, and current limits.

### Session archive

- Indexes plain `.jsonl` and Zstandard-compressed `.jsonl.zst` sessions under `~/.codex/sessions` without scanning the full archive on page load
- Caches the catalog and refreshes it when a search result is missing. Months and days use local time. Unreadable files are reported alongside the available sessions
- Browses human messages and tool calls from current and legacy session formats, excluding explicitly tagged injected context and deduplicating mirrored conversation records
- Distinguishes user, Codex-subtask, automation, and legacy sessions and browses their parent-child relationships as an expandable thread forest; lists reveal more sessions in batches
- Streams transcripts on demand and exposes every file through a bounded, byte-paginated Raw JSONL viewer

If a preview stops early, choose **Scan complete transcript**. Explorer only reports success after it receives a valid final message for the selected session and the stream ends. If you cancel or the stream fails, Explorer restores the preview so you can retry. A complete scan reads the whole file and displays up to 20,000 entries.

#### Searching sessions

Enter 3–200 characters in **Sessions** or **Search everything**. Both search the configured sessions directory. The session scan has a 20-second deadline and returns up to 100 readable matches across plain and compressed files, newest session start time first. The file path breaks ties.

The first search after a restart can be slower for long compressed transcripts. When a search reads a compressed file to the end, Explorer can build a small in-memory index (a Bloom filter). Later searches can skip unchanged files when the filter rules out a match. Explorer checks possible matches against the file itself.

The search cache can also remember one query that found no match per compressed file. The filters and queries stay in memory and disappear when the server stops. See [session search performance](docs/session-search-performance.md) for benchmarks and cache limits.

### Usage report

![Usage report showing session totals, active hours, and hourly token usage alongside remaining account quota](docs/images/usage_report.png)

- Scans plain and Zstandard-compressed active and archived sessions on demand, with cancellation and deduplication of repeated counters and copied events. Plain copies take precedence within a directory; active copies take precedence over the same archived rollout
- Groups input, cached input, output, and reasoning tokens by model, reasoning effort, and historical speed, with separate main-session and subagent totals
- Reports active session hours, overlap-merged active clock hours, per-session model breakdowns, and one-hour or six-hour usage windows
- Charts hourly usage alongside recorded account quota, with day/range selection, zoom, pan, fullscreen, and daily totals
- Separates quota limit IDs and windows, explains resets and unreliable gaps, and compares only continuously isolated local activity; includes data-quality diagnostics
- Saves the last successful report locally and restores it across workspace visits, page reloads, and app restarts; regeneration replaces it only after a successful scan
- Exports session, model, time-window, token-event, and quota datasets as CSV

## Using the usage report

Open **Usage report** to see the last successfully generated report automatically, including after a page reload or app restart. If no report exists, choose the start and end in your local timezone and press **Generate report**. To include new telemetry, adjust the period as needed and press **Regenerate report**. The end is exclusive. Scanning is explicit and cancellable; the previous report remains available during generation and after a failed or cancelled scan. Changing model, effort or speed filters reuses the saved telemetry. Session rows show their own filtered usage, with model breakdowns and one-hour or six-hour windows. CSV exports use UTC timestamps.

The progress indicator counts session files as Explorer indexes them, then shows how many eligible files it has processed. For large uncached files it also shows the amount read in the current file, measured after decompression. **Cancel** is available during indexing and scanning. Once saving begins, Explorer finishes the update. Even a one-day report can need older files to reconcile resumed sessions and avoid counting the same usage twice.

Choose up to 3,660 days per report. The table shows windows in batches of 240 and exports the entire selected range. After an update, use **Regenerate report** to apply accounting corrections to previously saved results.

The latest successful telemetry is stored atomically in the gitignored `.cache/usage-reports/` directory, separately for each configured Codex home and pair of session roots. Session and Memory sources remain unchanged. Cached telemetry stays on your machine.

Regeneration reuses unchanged file headers and normalized reporting evidence. The app stores evidence in the gitignored `.cache/usage-evidence/` directory so it can be reused after a restart. The first scan builds this cache and can take longer. Revision checks include file identity, size, modification time, and change time. If macOS renumbers a volume, Explorer can reuse evidence at the same path when the inode, size and both timestamps still match and at least one timestamp has sub-millisecond precision. Changed files and files with more than 64 MiB of normalized evidence are scanned again.

The cache contains no conversation text, but it can contain session identifiers, paths, timestamps, and usage data. It is independent of the selected report period. You can delete the evidence cache to reclaim space. The next scan rebuilds it. Entries for removed source files remain until the cache is deleted.

The running process also keeps an estimated 64 MiB of evidence and 8 MiB of headers in memory. It evicts older entries as needed and prunes removed sources. Ordinary transcript timestamp runs retain only their activity maximum; counters, settings, boundaries and diagnostics remain intact.

All report processing runs in the app's TypeScript runtime; no Python process, external account API, or private reference-report directory is required.

Tokens are input + output. Cached input and reasoning output are subsets. Invalid counters leave the last valid baseline intact. Equal increments at the same timestamp count separately within a file. An active rollout takes precedence over an archived copy with the same session ID and uncompressed filename, even if the directory changed. Forks without replayed counters start from their first recorded request.

Snapshots from another thread establish a baseline. When a session resumes, Explorer also checks earlier counters, including those outside the report period. If a counter carries over 100 tokens and the next reading reaches 130, only the 30 new tokens count toward the resumed session.

Explorer matches compaction requests to their markers by response ID. It adds the request's usage separately only if the counters haven't already included it. A carried-over total alone cannot account for a new compaction.

Explorer reads recorded model and effort values, including `gpt-6.3-astra` and `max`. It makes no model requests. Historical `service_tier` values `priority` and `fast` map to fast, `default` and `normal` to normal. Automatic or unavailable settings count as unknown. Earlier `ultrafast` records remain distinct. The [GPT-6.3 guide](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6.3-astra) describes persistent reasoning as a separate mode. Explorer never infers it from effort or elapsed time.

Active session hours exclude pauses between turns and count concurrent sessions separately. Active clock hours merge overlap. Missing task boundaries make rates approximate. Usage from restored streams is excluded when its recorded time cannot be reconciled with explicit task boundaries. Short task-start logging delays preserve requests inside those boundaries. Shifted task timestamps still make activity approximate and block unsafe quota attribution.

Quota is account-wide, so model filters never alter its timeline. Each limit ID/window is kept separate. Resets, stale readings and gaps over five minutes break the line. Comparisons require continuous isolated local activity, matching model/effort/speed and a configurable minimum measured duration. Percentage points are observations, not token prices or proof that one setting is cheaper; remote usage is unobserved. The data-quality section reports skipped telemetry and unknown speed.

## Privacy & security

- Markdown previews in Memory and Sessions display image descriptions without fetching embedded images.
- Database browsing and queries use SQLite's read-only flag; the query endpoint rejects write and schema-changing statements. The only database mutation is a separately confirmed **Forget project…** transaction, which deletes matching `stage1_outputs` rows from the single active `memories_<version>.sqlite` store. Scheduler jobs and development/snapshot databases remain unchanged.
- Memory files change only when you explicitly press **Save**, **Apply Forget plan**, or confirm the separate advanced **Delete orphaned file…** workflow. Save rejects stale revisions before atomic replacement. Forget remains the only regular deletion path. Orphan cleanup blocks referenced files, session-linked files, positive Memories, and aggregate files; it revalidates the exact revision and verifies an external backup before deleting one confirmed file.
- Forget uses verified backups outside the Memory corpus and attempts coordinated rollback on runtime failures without overwriting concurrent changes. A hard process or system crash can require manual recovery. Forget is not complete erasure: backups, tombstones, and session history remain, and there is no automatic resurfacing watcher or user-facing Undo.
- Session files are strictly read-only. Large previews state exactly why content was omitted. A complete transcript scan reads the full file while retaining at most 20,000 entries; the Raw JSONL viewer retains one fixed-size page of decoded bytes at a time. Compressed raw pages stream the file to determine its decoded size; session sizes in the catalog describe disk storage.
- Usage reports read existing local telemetry, never fetch live account limits, and write local report and evidence caches. Cached data and external Forget/orphan-cleanup backups can contain sensitive data.
- The app reads whatever is in `~/.codex` — that can include prompts, conversations, and memories. Treat any screenshot, CSV export, or shared query result as potentially sensitive.
- Intended for `localhost` only. The API routes have **no authentication**, so anyone who can reach the port can read databases, edit or delete eligible Memory content, and apply Project Forget database changes. Do not deploy this or bind it to a public interface.
- CSV exports are written wherever your browser downloads go and are gitignored inside this repo by default.

## Run locally

```bash
npm install
npm run dev -- --hostname 127.0.0.1
```

Then open [http://localhost:3333](http://localhost:3333).

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `CODEX_HOME` | `~/.codex` | Codex data root for SQLite discovery, default Memory/session roots, and usage-report session titles |
| `CODEX_DB_DIRECTORY` | – | Additional directory of SQLite files to include |
| `CODEX_MEMORY_DIRECTORY` | `$CODEX_HOME/memories` | Markdown memory root |
| `CODEX_SESSIONS_DIRECTORY` | `$CODEX_HOME/sessions` | JSONL session archive root |
| `CODEX_ARCHIVED_SESSIONS_DIRECTORY` | `$CODEX_HOME/archived_sessions` | Archived JSONL root inspected read-only for usage reports, Project Forget provenance, and orphan dependencies |

[Codex can populate both `memories` and `memories_v2`](https://developers.openai.com/codex/memories/). Explorer keeps one configured Markdown root for search, edits, and verification. To inspect the other store, set `CODEX_MEMORY_DIRECTORY` to its absolute path and restart Explorer. Project Forget also checks the active Memory database under `CODEX_HOME`. Codex may regenerate files in the background. Use the Codex memory settings to control future generation.

```bash
CODEX_DB_DIRECTORY=/absolute/path/to/databases npm run dev -- --hostname 127.0.0.1
```

## Checks

```bash
npm run typecheck
npm run lint
npm run build
npm test
npm run test:acceptance
npm run test:coverage
npm run test:e2e
npm run test:mutation
```

Node 24 or newer is recommended because the app uses the built-in `node:sqlite` module and does not need a native SQLite package.
Session full-text search, including unified search, also expects [`rg` (ripgrep)](https://github.com/BurntSushi/ripgrep) on `PATH`.

Browser checks require Google Chrome and a successful `npm run build`; the Playwright configuration starts a separate production server on `127.0.0.1:3317` against temporary fixture data, not your Codex home.

## Tech stack

- [Next.js 16](https://nextjs.org/) (App Router) with React 19 and TypeScript
- [Tailwind CSS 4](https://tailwindcss.com/) with Radix UI primitives and shadcn/ui components
- [Recharts](https://recharts.org/) and an interactive SVG usage/quota chart for analytics, [react-markdown](https://github.com/remarkjs/react-markdown) + `remark-gfm` for Markdown rendering
- Node's built-in `node:sqlite` for read-only browsing and confirmed Project Forget transactions

## Contributing

Issues and pull requests are welcome. Please run the checks above before opening a PR.

## License

[MIT](LICENSE)

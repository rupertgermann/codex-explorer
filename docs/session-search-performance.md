# Session search performance

Sessions and unified search both call `SessionRepository.search`. Ripgrep finds matching plain paths. The repository ranks those paths and previously verified compressed files by start time, breaking ties by path. It reads excerpts in batches of up to eight, continuing past failures and empty hits until the newest 100 readable matches are confirmed or the candidates run out.

A new or changed compressed file needs a scan even if it is too old to rank, so read errors can still surface. One decoder supplies the header and matching lines. Search collects excerpts for candidates that could still make the top 100 at that point. A later hit can displace an earlier one. This avoids a second decompression and keeps only 100 results plus the batch in progress.

The process keeps a 16 MiB budget for estimated rank entry sizes, separate from the 8 MiB header cache. Rank entries hold a path, file revision and start time. A compressed file becomes eligible for skipping only after decoding to the end of that revision. Three early matches can stop the scan before that happens. Such files will need another scan on the next search. Selective queries may still need every compressed file. See [selective compressed searches](#selective-compressed-searches-64) for the later filter optimization.

## Ranking results (#62)

Measured on macOS with Node 24.18.0 and ripgrep 16.0.0. Times are milliseconds, baseline `e1de489` → revised `6eb039d`. Each warm value is the median of three calls. The first broad column is a single call per archive and is more sensitive to other activity on the machine.

| Sessions | Format | First broad | Warm broad | Warm selective |
| ---: | --- | ---: | ---: | ---: |
| 1,000 | Plain | 228 → 149 | 139 → 42 | 17 → 18 |
| 1,000 | Zstandard | 260 → 170 | 155 → 36 | 124 → 112 |
| 1,000 | Mixed | 256 → 296 | 172 → 66 | 136 → 115 |
| 10,000 | Plain | 1,982 → 1,609 | 1,396 → 357 | 271 → 260 |
| 10,000 | Zstandard | 2,113 → 1,357 | 1,360 → 187 | 1,306 → 1,197 |
| 10,000 | Mixed | 2,047 → 1,309 | 1,407 → 318 | 724 → 1,476 |
| 50,000 | Plain | 10,336 → 6,668 | 9,753 → 1,960 | 1,683 → 2,510 |
| 50,000 | Zstandard | 12,706 → 6,984 | 10,194 → 1,316 | 6,624 → 6,952 |
| 50,000 | Mixed | 12,393 → 7,133 | 10,102 → 2,030 | 4,027 → 3,957 |

At 50,000 sessions, warm broad searches took 80–87% less time. First broad searches took 35–45% less time. The 1,000-session mixed archive had a slower first call. Selective timings varied in both directions. The changes primarily benefit searches that can stop after confirming the newest 100 matches.

### Selective follow-up

The two largest selective slowdowns warranted a second check. Both implementations searched the same files in alternating order, with one warm-up per version and no preceding broad search. Every returned result, including all metadata and excerpt text, compared equal.

- For 10,000 mixed files, the three-call warm medians were 748 → 687 ms.
- For 50,000 plain files, the three-call medians were 1,795 → 2,510 ms. A longer run with eight warm calls per version measured 1,600.5 → 1,612.5 ms. In that run, ripgrep took about 1.5 seconds, directory traversal about 130 ms and the remaining ranking and excerpt work 7 → 6 ms. The phase timings use the child process close event and the first candidate file check.

The large selective slowdowns did not consistently reproduce. The 50,000-file Zstandard selective median was 5% slower in the main comparison. A selective search can still require a complete scan, so there is no general speedup claim for that workload.

## Reproducing the comparison

Run `node scripts/benchmark-session-search.mjs` with Node 24 and ripgrep on the path. Pass one or more sizes to narrow the run, for example `node scripts/benchmark-session-search.mjs 1000`. To measure the baseline, copy the same script into the scripts directory of a disposable export of `e1de489` and run it there.

Each archive starts in a fresh Node process. Setup writes synthetic files in a temporary directory, with 1,000 files per folder, shuffled start times and four highly compressible messages of about 1 KiB each. Mixed archives alternate plain and Zstandard files. All files match the broad phrase. Every 997th file matches the selective phrase.

The timer covers the repository call, including ripgrep, directory traversal, ranking and excerpt extraction. After every call the script checks the exact ordered paths, three user excerpts with matching text and line numbers per result, and zero read errors. It runs each query four times, broad first, and reports the median of the last three as warm. The first broad call has empty application caches. Filesystem caches may already be warm. The selective query runs after the broad calls on the same repository.

These timings exclude fixture creation, assertions, HTTP and rendering. Long transcripts, cache eviction and different storage can change the outcome substantially.

## Selective compressed searches (#64)

For a compressed file, a complete scan can now save two kinds of evidence in memory. A literal miss rules out the same phrase and longer phrases containing it. A Bloom filter records overlapping three-character sequences from the decoded text. If any sequence in a new query is absent, the file cannot match. A possible hit always goes through the normal matcher. Collisions and saturated filters can cost extra reads.

Search checks the path and file revision on every query. It only saves evidence after decoding an unchanged, complete single frame. A separate [Zstandard frame boundary check](https://www.rfc-editor.org/rfc/rfc8878.html#section-3.1.1) catches truncated streams that the decoder can end without an error. Concatenated frames remain on the existing uncached path. A missing excerpt alone cannot establish that the text was absent. The filter covers the entire final decoded chunk, including lines after the third hit. Incomplete scans, errors and cache misses fall back to normal search. Queries outside printable ASCII and locales with contextual case mappings (Azeri, Lithuanian and Turkish) bypass this optimization. Unicode content still goes through the same lowercase conversion as the matcher.

The separate process-local cache has a 48 MiB estimated budget. Each entry holds the path, revision, start time, filter and at most one absent lowercase query of up to 200 characters. No transcript or excerpt is retained in this cache and nothing is written to disk. Files under 2 KiB compressed use 512-byte filters. Larger files use 4 KiB. On the long fixture, five absent three-character queries reopened 0–300 files each with 512-byte filters and zero with 4 KiB filters. Long files and long paths reduce the number of entries that fit.

### Measurements

Times in milliseconds compare baseline `49e63ab` → revised search on macOS, Node 24.18.0 and ripgrep 16.0.0. Run `node scripts/benchmark-selective-search.mjs 50000`, substituting `1000`, `10000` or `300 long` for the other archives. Copy the script into the baseline export to compare versions. Each run uses a fresh process and temporary Zstandard files. The short fixture has four highly repetitive user messages. The long fixture has 128 messages per session with changing identifiers, code, paths, multilingual text and denser output in every fourth file.

| Sessions | First selective | Repeat | Refinement | Unseen | Broad |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 197 → 198 | 122 → 21 | 116 → 18 | 121 → 19 | 33 → 31 |
| 10,000 | 1,748 → 1,285 | 1,320 → 135 | 1,031 → 139 | 1,012 → 139 | 171 → 147 |
| 50,000 | 7,912 → 7,310 | 6,085 → 851 | 6,172 → 832 | 6,121 → 903 | 887 → 864 |
| 300 long | 248 → 410 | 217 → 19 | 269 → 17 | 200 → 16 | 29 → 29 |

The columns follow execution order. First and refinement are single calls. Repeat and broad are medians of three calls, and unseen is the median of three different phrases that hit different sessions. Each call checks ordered paths, three excerpts per match, roles, line numbers and read errors. On the 50,000-file fixture, the revised warm selective queries opened 51 compressed streams apiece, down from 50,000. Both implementations opened 100 streams for warm broad queries. The first selective call still reads every file and pays to build filters. No general improvement is expected for broad queries.

Before the frame check was added, three additional cold runs per version, alternating execution order, gave medians of 1,505 → 1,635 ms on 10,000 short files and 283 → 487 ms on 300 long files. The extra cost on long transcripts was consistent.

### Decompression concurrency

During development, three cold runs per setting compared file batch size and the Node worker pool on 3,000 short and 300 long files. Median times for the default eight-file batch and four workers were 447 and 428 ms. Sixteen files and four workers took 428 and 433 ms. Sixteen files and eight workers took 442 and 432 ms. Four files and four workers took 525 and 474 ms, and 32 files and eight workers took 434 and 439 ms. Larger batches increased concurrent buffering without a consistent benefit, so the scheduling settings stay unchanged.

# Session search performance

Sessions and unified search both call `SessionRepository.search`. Ripgrep finds matching plain paths. The repository ranks those paths and previously verified compressed files by start time, breaking ties by path. It reads excerpts in batches of up to eight, continuing past failures and empty hits until the newest 100 readable matches are confirmed or the candidates run out.

A new or changed compressed file needs a scan even if it is too old to rank, so read errors can still surface. One decoder supplies the header and matching lines. Search collects excerpts for candidates that could still make the top 100 at that point. A later hit can displace an earlier one. This avoids a second decompression and keeps only 100 results plus the batch in progress.

The process keeps a 16 MiB budget for estimated rank entry sizes, separate from the 8 MiB header cache. Rank entries hold a path, file revision and start time. A compressed file becomes eligible for skipping only after decoding to the end of that revision. Three early matches can stop the scan before that happens. Such files will need another scan on the next search. Selective queries may still need every compressed file.

## Results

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

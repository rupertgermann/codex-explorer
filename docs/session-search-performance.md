# Session search performance

Sessions and unified search both call `SessionRepository.search`. Ripgrep finds matching plain paths. The repository ranks those paths and previously verified compressed files by start time, breaking ties by path. It reads excerpts in batches of up to eight, continuing past failures and empty hits until the newest 100 readable matches are confirmed or the candidates run out.

A new or changed compressed file needs a scan even if it is too old to rank, so read errors can still surface. One decoder supplies the header and matching lines. Search collects excerpts for candidates that could still make the top 100 at that point. A later hit can displace an earlier one. This avoids a second decompression and keeps only 100 results plus the batch in progress.

The process keeps a 16 MiB budget for estimated rank entry sizes, separate from the 8 MiB header cache. Rank entries hold a path, file revision and start time. A compressed file becomes eligible for skipping only after decoding to the end of that revision. Three early matches can stop the scan before that happens. Such files will need another scan on the next search. Selective queries may still need every compressed file.

## Reproducing the comparison

Run `node scripts/benchmark-session-search.mjs` with Node 24 and ripgrep on the path. Pass one or more sizes to narrow the run, for example `node scripts/benchmark-session-search.mjs 1000`. To measure the baseline, copy the same script into the scripts directory of a disposable export of `e1de489` and run it there.

Each archive starts in a fresh Node process. Setup writes synthetic files in a temporary directory, with 1,000 files per folder, shuffled start times and four highly compressible messages of about 1 KiB each. Mixed archives alternate plain and Zstandard files. All files match the broad phrase. Every 997th file matches the selective phrase.

The timer covers the repository call, including ripgrep, directory traversal, ranking and excerpt extraction. After every call the script checks the exact ordered paths, three user excerpts with matching text and line numbers per result, and zero read errors. It runs each query four times, broad first, and reports the median of the last three as warm. The first broad call has empty application caches. Filesystem caches may already be warm. The selective query runs after the broad calls on the same repository.

These timings exclude fixture creation, assertions, HTTP and rendering. Long transcripts, cache eviction and different storage can change the outcome substantially.

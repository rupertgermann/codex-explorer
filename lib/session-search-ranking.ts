import type { SessionSearchResult, SessionSummary } from "./sessions.ts";

const RESULT_LIMIT = 100;

export type SearchRank = Pick<SessionSummary, "path" | "startedAt">;

export function newestFirst(left: SearchRank, right: SearchRank) {
  return right.startedAt - left.startedAt || left.path.localeCompare(right.path);
}

/** Reserve slots for earlier candidates in this batch. Misses free those slots for backfill. */
export function canRank(results: SessionSearchResult[], candidate: SearchRank, ahead = 0) {
  const cutoff = results[RESULT_LIMIT - 1 - ahead];
  return !cutoff || newestFirst(candidate, cutoff) < 0;
}

/** Keep only the best matches seen so far, regardless of archive order or format. */
export function insertRankedMatch(results: SessionSearchResult[], candidate: SessionSearchResult) {
  const index = results.findIndex(result => newestFirst(candidate, result) < 0);
  if (index < 0) {
    if (results.length < RESULT_LIMIT) results.push(candidate);
    return;
  }
  if (results.length === RESULT_LIMIT) results.pop();
  results.splice(index, 0, candidate);
}

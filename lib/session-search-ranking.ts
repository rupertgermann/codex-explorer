import type { SessionSearchResult, SessionSummary } from "./sessions.ts";

const RESULT_LIMIT = 100;

export function newestFirst(left: SessionSummary, right: SessionSummary) {
  return right.startedAt - left.startedAt || left.path.localeCompare(right.path);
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

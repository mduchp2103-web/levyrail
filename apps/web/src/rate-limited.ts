import { ApiProblem } from "./api.js";

/**
 * A `429` in words (R6-12a, C12 round 6): the person is told that the request was refused for
 * coming too often and how long to wait, from `Retry-After` (spec §1.7), not "Could not reach
 * Levyrail". Nothing was recorded: the server refused before acting.
 */
export function rateLimitedLine(err: unknown): string | null {
  if (!(err instanceof ApiProblem) || err.problem.status !== 429) return null;
  const s = err.problem.retryAfterSeconds;
  return s === undefined || s <= 0
    ? "Too many requests in a minute. Try again in a minute."
    : `Too many requests in a minute. Try again in ${String(s)} s.`;
}

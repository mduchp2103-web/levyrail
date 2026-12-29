import { ApiProblem } from "./api.js";

/**
 * A short-term `429` in words (R6-12a, C12 round 6): the person is told that the request was
 * refused for coming too often and how long to wait, from `Retry-After` (spec §1.7), not "Could not
 * reach Levyrail". Nothing was recorded: the server refused before acting. Limits run per minute
 * or per hour (spec §1.7, "5 per user per hour"), so the line names no window; from 120 s the wait
 * reads in minutes, rounded up. A daily quota (`quota_exceeded`, §6.5) is no short wait: `null`,
 * and the caller's own line shows (C9 on #2626).
 */
export function rateLimitedLine(err: unknown): string | null {
  if (!(err instanceof ApiProblem) || err.problem.status !== 429) return null;
  if (err.problem.code === "quota_exceeded") return null;
  const s = err.problem.retryAfterSeconds;
  if (s === undefined || s <= 0) return "Too many requests for now. Try again shortly.";
  const wait = s >= 120 ? `${String(Math.ceil(s / 60))} min` : `${String(s)} s`;
  return `Too many requests for now. Try again in ${wait}.`;
}

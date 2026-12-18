import { z } from "zod";
import { OutRfc3339, Rfc3339, Uuid } from "./common.js";

/**
 * `GET /v1/agents/verified-rate` (ADR-016, docs/api-spec-v1.md §4.18): each agent's verified rate,
 * session only. The org is the session's; no org id is ever sent (hard rule 2). `planned` until
 * its route is served. Counts are counts, not money (hard rule 1 does not apply).
 */

/** The longest window a reader may ask for (§4.18). */
export const VERIFIED_RATE_MAX_WINDOW_DAYS = 366;
/** Below this many finished actions the rate is `null`: not enough data (ADR-016 §2.3). */
export const VERIFIED_RATE_MIN_FINISHED = 5;

/** The ten classes of ADR-016 §2.1, in its order; each counted action is in exactly one. */
export const VERIFIED_RATE_CLASSES = [
  "denied_by_policy",
  "rejected",
  "invalidated",
  "lapsed",
  "pending",
  "execution_failed",
  "unknown",
  "verification_failed",
  "verified",
  "not_checked",
] as const;
export type VerifiedRateClass = (typeof VERIFIED_RATE_CLASSES)[number];

/** The five classes of `finished`, the rate's denominator (§4.18). Only `verified` counts as good. */
export const VERIFIED_RATE_FINISHED = [
  "verified",
  "verification_failed",
  "execution_failed",
  "unknown",
  "not_checked",
] as const satisfies readonly VerifiedRateClass[];

const DAY_MS = 86_400_000;

/**
 * The query, every field optional. `since` and `until` are RFC 3339; when both are given, `since`
 * is before `until` and the window is at most 366 days (§4.18). With one or none given, the server
 * applies the defaults (`until` = the request's time, `since` = `until` − 30 days) and checks the
 * same bounds. `agent_id` is any string: a value that is not one of the org's agents, or not a
 * UUID, gives an empty list, never `404` or `403` (ADR-016 §2.5). Any other parameter is refused.
 */
export const VerifiedRateQuery = z
  .object({
    since: Rfc3339.optional(),
    until: Rfc3339.optional(),
    agent_id: z.string().optional(),
  })
  .strict()
  .superRefine((q, ctx) => {
    if (q.since === undefined || q.until === undefined) return;
    // compared to the millisecond: two bounds closer than that are one instant here
    const since = Date.parse(q.since);
    const until = Date.parse(q.until);
    if (!(since < until))
      ctx.addIssue({ code: "custom", path: ["since"], message: "since is before until" });
    else if (until - since > VERIFIED_RATE_MAX_WINDOW_DAYS * DAY_MS)
      ctx.addIssue({ code: "custom", path: ["since"], message: "a window of at most 366 days" });
  });
export type VerifiedRateQuery = z.infer<typeof VerifiedRateQuery>;

const Count = z.number().int().nonnegative();

/** `floor(10000 × verified / finished)`, `null` when `finished` < 5 (ADR-016 §2.3, §2.7). */
export const verifiedRateBp = (verified: number, finished: number): number | null =>
  finished < VERIFIED_RATE_MIN_FINISHED ? null : Math.floor((10000 * verified) / finished);

/**
 * One agent's counts. `proposed` is the total of the ten classes; `sandbox` is counted apart and is
 * in no class (ADR-016 §2.2); `finished` is the total of the five finished classes; the rate
 * follows from them. An answer whose counts do not add up is not this contract.
 */
export const AgentVerifiedRate = z
  .object({
    agent_id: Uuid,
    agent_name: z.string().min(1).max(64),
    proposed: Count,
    denied_by_policy: Count,
    rejected: Count,
    invalidated: Count,
    lapsed: Count,
    pending: Count,
    execution_failed: Count,
    unknown: Count,
    verification_failed: Count,
    verified: Count,
    not_checked: Count,
    sandbox: Count,
    finished: Count,
    verified_rate_bp: z.number().int().min(0).max(10000).nullable(),
  })
  .strict()
  .refine((a) => a.proposed === VERIFIED_RATE_CLASSES.reduce((n, c) => n + a[c], 0), {
    message: "proposed is the total of the ten classes",
    path: ["proposed"],
  })
  .refine((a) => a.finished === VERIFIED_RATE_FINISHED.reduce((n, c) => n + a[c], 0), {
    message:
      "finished is verified + verification_failed + execution_failed + unknown + not_checked",
    path: ["finished"],
  })
  .refine((a) => a.verified_rate_bp === verifiedRateBp(a.verified, a.finished), {
    message: "verified_rate_bp is floor(10000 × verified / finished), null below 5 finished",
    path: ["verified_rate_bp"],
  });
export type AgentVerifiedRate = z.infer<typeof AgentVerifiedRate>;

/**
 * The answer: the window used, and every agent of the session's org (also one with no action in
 * the window), each agent once. The server orders them by `agent_name`, then `agent_id` (§4.18);
 * the order is not checked here, since §4.18 names no collation. One answer holds every agent: a
 * deliberate exception to the cursor convention (§1.9, §4.18).
 *
 * The schemas here are the server's current shape, strict as the other response contracts: a
 * later class or field is an additive change (§1.9) that updates them in the same PR. A client
 * reading the answer ignores a field it does not know, and counts a class it does not know into
 * `proposed` (as `apps/web/src/verified-rate.ts` does); it never adopts this strictness.
 */
export const VerifiedRateResponse = z
  .object({
    window: z.object({ since: OutRfc3339, until: OutRfc3339 }).strict(),
    agents: z.array(AgentVerifiedRate),
  })
  .strict()
  .meta({
    description:
      'Each agent\'s verified rate over the window (spec §4.18; ADR-016). A client shows it as "verified rate" with its denominator and window, never as a trust score or a bare percentage, and on nothing public.',
  })
  .refine((r) => Date.parse(r.window.since) < Date.parse(r.window.until), {
    message: "since is before until",
    path: ["window"],
  })
  .refine((r) => new Set(r.agents.map((a) => a.agent_id)).size === r.agents.length, {
    message: "each agent once",
    path: ["agents"],
  });
export type VerifiedRateResponse = z.infer<typeof VerifiedRateResponse>;

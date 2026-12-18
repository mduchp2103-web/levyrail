import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/**
 * One agent's verified rate over a window (ADR-016; docs/api-spec-v1.md §4.18). Every count is of
 * actions with `since <= created_at < until`, each in exactly one class from its current state
 * (§2.1); `sandbox` actions are in no class and counted apart (§2.2). Counts, not money.
 */
export interface AgentVerifiedRate {
  readonly agentId: string;
  readonly agentName: string;
  /** The total of the ten classes. */
  readonly proposed: number;
  readonly deniedByPolicy: number;
  readonly rejected: number;
  readonly invalidated: number;
  readonly lapsed: number;
  readonly pending: number;
  readonly executionFailed: number;
  readonly unknown: number;
  readonly verificationFailed: number;
  readonly verified: number;
  readonly notChecked: number;
  readonly sandbox: number;
  /** verified + verification_failed + execution_failed + unknown + not_checked (§2.3). */
  readonly finished: number;
  /** floor(10000 × verified / finished), 0–10000; null when finished < 5 (§2.3). */
  readonly scoreBp: number | null;
}

/** A window that ADR-016 §2.4 refuses: `since >= until`, longer than 366 days, or not a time. */
export class VerifiedRateWindowError extends Error {
  constructor(readonly field: "since" | "until") {
    super(`verified rate: invalid window (${field})`);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_WINDOW_MS = 366 * 24 * 3_600_000;

type Row = Record<
  | "agent_id"
  | "agent_name"
  | "denied_by_policy"
  | "rejected"
  | "invalidated"
  | "lapsed"
  | "pending"
  | "execution_failed"
  | "unknown"
  | "verification_failed"
  | "verified"
  | "not_checked"
  | "sandbox",
  string
>;

/**
 * The verified rate of every agent of the session's org (ADR-016 §2.7), by name then id. `tx` is
 * inside `withOrg`, and the org is always `app_current_org_id()`, the credential's: no caller can
 * name another. Every table read also filters on it explicitly: RLS lets an agency see its client
 * orgs' rows, and they are never mixed in (§2.5). An `agentId` that is not a UUID, or not one of the
 * org's agents, gives an empty list. The query never reads the clock: a "recent open job" is one
 * created less than 24 hours before `until`, and not after it, so a window gives the same counts as
 * long as the states do not change (§2.1, §2.4).
 */
export async function agentVerifiedRates(
  tx: Db,
  w: { readonly since: Date; readonly until: Date; readonly agentId?: string },
): Promise<AgentVerifiedRate[]> {
  const since = w.since.getTime();
  const until = w.until.getTime();
  if (!Number.isFinite(until)) throw new VerifiedRateWindowError("until");
  if (!Number.isFinite(since) || since >= until || until - since > MAX_WINDOW_MS)
    throw new VerifiedRateWindowError("since");
  if (w.agentId !== undefined && !UUID.test(w.agentId)) return [];
  const s = w.since.toISOString();
  const u = w.until.toISOString();
  const recent = (kind: "verify" | "reconcile") => sql`EXISTS (
      SELECT 1 FROM jobs j
       WHERE j.org_id = app_current_org_id() AND j.action_id = a.id AND j.kind = ${kind}
         AND j.status IN ('queued', 'claimed')
         AND j.created_at > ${u}::timestamptz - interval '24 hours'
         AND j.created_at <= ${u}::timestamptz)`;
  const result: unknown = await tx.execute(sql`
    WITH classed AS (
      SELECT g.id AS agent_id, g.name AS agent_name,
             CASE
               WHEN a.id IS NULL THEN NULL
               WHEN a.sandbox THEN 'sandbox'
               WHEN a.authorization_status = 'DENIED' THEN 'denied_by_policy'
               WHEN a.authorization_status = 'REJECTED' THEN 'rejected'
               WHEN a.authorization_status = 'INVALIDATED' THEN 'invalidated'
               WHEN a.execution_status = 'FAILED' THEN 'execution_failed'
               WHEN a.verification_status = 'UNKNOWN'
                 OR (a.execution_status = 'UNKNOWN' AND NOT ${recent("reconcile")}) THEN 'unknown'
               WHEN a.verification_status = 'FAILED' THEN 'verification_failed'
               WHEN a.verification_status = 'VERIFIED' THEN 'verified'
               WHEN a.execution_status = 'UNKNOWN'
                 OR (a.execution_status = 'SUCCEEDED' AND a.verification_status = 'NOT_CHECKED'
                     AND ${recent("verify")}) THEN 'pending'
               WHEN a.execution_status = 'SUCCEEDED' AND a.verification_status = 'NOT_CHECKED'
                 THEN 'not_checked'
               WHEN a.authorization_status IN ('EXPIRED', 'CANCELLED') THEN 'lapsed'
               ELSE 'pending'
             END AS c
        FROM action_agents g
        LEFT JOIN actions a
          ON a.agent_id = g.id AND a.org_id = app_current_org_id()
         AND a.created_at >= ${s}::timestamptz AND a.created_at < ${u}::timestamptz
       WHERE g.org_id = app_current_org_id()
         ${w.agentId === undefined ? sql`` : sql`AND g.id = ${w.agentId}::uuid`}
    )
    SELECT agent_id, agent_name,
           count(*) FILTER (WHERE c = 'denied_by_policy')::text AS denied_by_policy,
           count(*) FILTER (WHERE c = 'rejected')::text AS rejected,
           count(*) FILTER (WHERE c = 'invalidated')::text AS invalidated,
           count(*) FILTER (WHERE c = 'lapsed')::text AS lapsed,
           count(*) FILTER (WHERE c = 'pending')::text AS pending,
           count(*) FILTER (WHERE c = 'execution_failed')::text AS execution_failed,
           count(*) FILTER (WHERE c = 'unknown')::text AS unknown,
           count(*) FILTER (WHERE c = 'verification_failed')::text AS verification_failed,
           count(*) FILTER (WHERE c = 'verified')::text AS verified,
           count(*) FILTER (WHERE c = 'not_checked')::text AS not_checked,
           count(*) FILTER (WHERE c = 'sandbox')::text AS sandbox
      FROM classed
     GROUP BY agent_id, agent_name
     ORDER BY agent_name COLLATE "C", agent_id`);
  const rows = Array.isArray(result) ? (result as Row[]) : (result as { rows: Row[] }).rows;
  return rows.map((r) => {
    const n = (k: keyof Row) => Number(r[k]);
    const verified = n("verified");
    const finished =
      verified + n("verification_failed") + n("execution_failed") + n("unknown") + n("not_checked");
    const proposed =
      finished +
      n("denied_by_policy") +
      n("rejected") +
      n("invalidated") +
      n("lapsed") +
      n("pending");
    return {
      agentId: r.agent_id,
      agentName: r.agent_name,
      proposed,
      deniedByPolicy: n("denied_by_policy"),
      rejected: n("rejected"),
      invalidated: n("invalidated"),
      lapsed: n("lapsed"),
      pending: n("pending"),
      executionFailed: n("execution_failed"),
      unknown: n("unknown"),
      verificationFailed: n("verification_failed"),
      verified,
      notChecked: n("not_checked"),
      sandbox: n("sandbox"),
      finished,
      // Integers only, rounded down (§2.3).
      scoreBp: finished < 5 ? null : Math.floor((10_000 * verified) / finished),
    };
  });
}

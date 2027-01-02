import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

const rows = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

export interface RateLimitHit {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetAt: Date;
}

/**
 * Counts one request in a fixed window (ADR-005 §2.5) and says whether it is inside the limit.
 *
 * - `bucket` is `<class>:<id>` where the id is a 64-hex HMAC or a uuid (`ip:<hmac>`,
 *   `key:<api key id>`, `session:<session id>`); the database refuses anything else, so an
 *   address is never stored in clear. The window length is part of the counter's key.
 * - Call it on the pool, **outside any transaction** (never inside `withOrg`). Inside a
 *   transaction the hit holds its row lock until commit, so every request of that IP or key
 *   queues behind it, and a rollback uncounts it. The database cannot enforce this.
 * - A database error must fail the request (fail closed, `503`); never treat it as "allowed".
 * - Only the tenant pool (`levyrail_app`) may call it; the auth pool cannot (ADR-005a).
 */
export async function rateLimitHit(
  db: Db,
  bucket: string,
  windowSeconds: number,
  max: number,
): Promise<RateLimitHit> {
  const [r] = await rows<{
    allowed: boolean;
    max_hits: number;
    remaining: number;
    reset_at: Date | string;
  }>(
    db,
    sql`select allowed, max_hits, remaining, reset_at from rate_limit_hit(${bucket}, ${windowSeconds}, ${max})`,
  );
  if (r === undefined) throw new Error("rate_limit_hit returned no row");
  const resetAt = new Date(r.reset_at);
  if (Number.isNaN(resetAt.getTime())) throw new Error("rate_limit_hit returned an unreadable row");
  return { allowed: r.allowed, limit: r.max_hits, remaining: r.remaining, resetAt };
}

/**
 * Takes one unit of today's action quota of the account of this transaction's org (ADR-005 §2.10;
 * an org's account is its parent, or itself), or returns false when the day is full (→ `429 quota_exceeded`).
 *
 * Where to call it: in the SAME nested transaction (savepoint) as the insert of the action,
 * immediately before that insert. Then a replay (no insert) takes no unit, a raced replay or a
 * refused proposal returns its unit with the savepoint, and the account's usage row is not locked
 * while the CMS is read. Taken earlier, in the outer transaction, the unit would survive the
 * savepoint's rollback and a replay would pay.
 *
 * The org comes from the session and the day from the database clock (UTC). Run it under
 * `withOrg` (READ COMMITTED), never under `withOrgSnapshot`; map SQLSTATE 40001 to a retry or
 * `503`, not to `500`.
 */
export async function takeActionQuota(tx: Db, max: number): Promise<boolean> {
  const [r] = await rows<{ taken: boolean }>(tx, sql`select take_action_quota(${max}) as taken`);
  return r?.taken === true;
}

/**
 * Seconds until the daily action quota resets: the distance to the next UTC midnight on the
 * DATABASE clock, the clock that decides the quota's day (`Retry-After` of `429 quota_exceeded`).
 * At least 1. Call it on the pool, outside the transaction that was refused.
 */
export async function secondsToQuotaReset(db: Db): Promise<number> {
  const [r] = await rows<{ s: number | string }>(
    db,
    sql`select greatest(1, ceil(extract(epoch from
          (date_trunc('day', clock_timestamp() at time zone 'UTC') + interval '1 day')
          - (clock_timestamp() at time zone 'UTC'))))::int as s`,
  );
  const s = Number(r?.s);
  if (!Number.isInteger(s) || s < 1 || s > 86_400) {
    throw new Error("secondsToQuotaReset returned an unreadable value");
  }
  return s;
}

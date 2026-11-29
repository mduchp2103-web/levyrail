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
 * `bucket` is `<class>:<opaque id>` and never holds an address in clear (`ip:<hmac>`,
 * `key:<api key id>`). Put the limit's class in the name: two limits must not share a bucket.
 * A database error must fail the request (fail closed); the caller never treats it as "allowed".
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
 * Takes one unit of today's action quota for the org of this transaction (ADR-005 §2.10), or
 * returns false when the day is full. Call it inside `withOrg`, as the FIRST write of the
 * propose transaction: a rollback gives the unit back, so a refused or replayed proposal costs
 * nothing. The org comes from the session and the day from the database clock.
 */
export async function takeActionQuota(tx: Db, max: number): Promise<boolean> {
  const [r] = await rows<{ taken: boolean }>(tx, sql`select take_action_quota(${max}) as taken`);
  return r?.taken === true;
}

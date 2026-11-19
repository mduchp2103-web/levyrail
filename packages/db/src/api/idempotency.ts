import { compareIdempotent } from "@levyrail/contracts";
import type { Problem } from "@levyrail/contracts";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { idempotencyKeys } from "../schema.js";

const HOUR_MS = 3_600_000;
/** Keys are kept at least 24 hours (draft-ietf-httpapi-idempotency-key-header). */
export const IDEMPOTENCY_MIN_TTL_MS = 24 * HOUR_MS;

export type BeginIdempotentResult =
  | { outcome: "new" }
  | { outcome: "replay"; responseStatus: number; responseBody: unknown }
  | { outcome: "mismatch"; problem: Problem }
  | { outcome: "in_flight"; problem: Problem };

/**
 * Claims `key` for this request. Exactly one of two concurrent callers gets `new`; the other
 * gets `in_flight` (the unique row serialises them). An expired row is taken over.
 * Run inside `withOrg` for the app role. The row is shared by the transaction that wrote it,
 * so call this in its own short transaction, before the work.
 */
export async function beginIdempotent(
  db: Db,
  orgId: string,
  key: string,
  method: string,
  path: string,
  fingerprint: string,
  now: Date,
  ttlMs: number = IDEMPOTENCY_MIN_TTL_MS,
): Promise<BeginIdempotentResult> {
  if (ttlMs < IDEMPOTENCY_MIN_TTL_MS) throw new RangeError("idempotency TTL must be at least 24h");
  const expiresAt = new Date(now.getTime() + ttlMs);
  for (let attempt = 0; attempt < 3; attempt++) {
    const inserted = await db
      .insert(idempotencyKeys)
      .values({
        orgId,
        key,
        method: method.toUpperCase(),
        path,
        fingerprint,
        state: "in_flight",
        createdAt: now,
        expiresAt,
      })
      .onConflictDoUpdate({
        target: [idempotencyKeys.orgId, idempotencyKeys.key],
        set: {
          method: method.toUpperCase(),
          path,
          fingerprint,
          state: "in_flight",
          responseStatus: null,
          responseBody: null,
          createdAt: now,
          expiresAt,
        },
        setWhere: sql`${idempotencyKeys.expiresAt} <= ${now.toISOString()}::timestamptz`,
      })
      .returning({ key: idempotencyKeys.key });
    if (inserted.length > 0) return { outcome: "new" };
    const [row] = await db
      .select()
      .from(idempotencyKeys)
      .where(and(eq(idempotencyKeys.orgId, orgId), eq(idempotencyKeys.key, key)));
    if (row === undefined) continue; // purged between the two statements: try again
    const verdict = compareIdempotent(
      { fingerprint: row.fingerprint, state: row.state as "in_flight" | "completed" },
      fingerprint,
    );
    if (verdict.outcome === "replay") {
      return {
        outcome: "replay",
        responseStatus: row.responseStatus ?? 0,
        responseBody: row.responseBody,
      };
    }
    return verdict;
  }
  throw new Error("idempotency key claim did not settle");
}

/** Stores the response so a retry gets it back. The body must not contain personal data. */
export async function completeIdempotent(
  db: Db,
  orgId: string,
  key: string,
  responseStatus: number,
  responseBody: unknown,
): Promise<void> {
  const done = await db
    .update(idempotencyKeys)
    .set({ state: "completed", responseStatus, responseBody })
    .where(
      and(
        eq(idempotencyKeys.orgId, orgId),
        eq(idempotencyKeys.key, key),
        eq(idempotencyKeys.state, "in_flight"),
      ),
    )
    .returning({ key: idempotencyKeys.key });
  if (done.length === 0) throw new RangeError("no in-flight idempotency key to complete");
}

/** Deletes expired rows of every org; returns how many. */
export async function purgeExpiredIdempotency(db: Db, now: Date): Promise<number> {
  const result: unknown = await db.execute(
    sql`select purge_expired_idempotency(${now.toISOString()}::timestamptz) as n`,
  );
  return Number((result as { rows: { n: string | number }[] }).rows[0]?.n ?? 0);
}

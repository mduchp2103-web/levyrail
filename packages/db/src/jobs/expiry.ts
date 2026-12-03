import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { type HeldJob, finish, underClaim } from "./outcome.js";

const one = (r: unknown): string => {
  const v = (r as { rows: { r: unknown }[] }).rows[0]?.r;
  if (typeof v !== "string") throw new Error("expiry: the database returned no result");
  return v;
};

export type TokenExpiryOutcome = "expired" | "revoked" | "not_due" | "noop" | "claim_lost";

/**
 * The `token_expiry` job (ADR-007 §2.4; migration 0053): under the worker's claim, an
 * unredeemed token that has expired or was revoked ends the execution UNKNOWN, and the job is
 * done in the same transaction. No network; the hold stays PENDING. `not_due` (the token is
 * live on the database clock) writes nothing and leaves the job claimed: it is handed out again
 * when its lease runs out. Call inside `withOrg` of the job's org.
 */
export async function runTokenExpiry(db: Db, job: HeldJob, now: Date): Promise<TokenExpiryOutcome> {
  return underClaim(db, job, "token_expiry", now, async (tx) => {
    const out = one(
      await tx.execute(sql`select expire_execution_token(${job.actionId}::uuid) as r`),
    ) as Exclude<TokenExpiryOutcome, "claim_lost">;
    if (out !== "not_due") await finish(tx, job);
    return out;
  });
}

export type ActionExpiryOutcome = "expired" | "not_due" | "noop" | "claim_lost";

/**
 * The `expire` job (ADR-007 §2.1; migration 0053): under the worker's claim, an action nobody
 * executed before its `expires_at` ends EXPIRED and its hold is released, with the job done, in
 * one transaction. `not_due` leaves the job claimed, as above. Call inside `withOrg`.
 */
export async function runActionExpiry(
  db: Db,
  job: HeldJob,
  now: Date,
): Promise<ActionExpiryOutcome> {
  return underClaim(db, job, "expire", now, async (tx) => {
    const out = one(
      await tx.execute(sql`select expire_action(${job.actionId}::uuid) as r`),
    ) as Exclude<ActionExpiryOutcome, "claim_lost">;
    if (out !== "not_due") await finish(tx, job);
    return out;
  });
}

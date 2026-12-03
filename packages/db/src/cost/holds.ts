// LEV-012 S4b (migration 0051; docs/lev-012/spec.md §6.1; ADR-004b §2): the two write paths of a
// hold. Both run inside the caller's transaction, with the org already set (withOrg): the
// functions take the tenant from the session, never from an argument.
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/** Why the database refused to move a hold. An operation of another tenant is `operation_not_found`. */
export const HOLD_ERROR_CODES = [
  "operation_not_found",
  "hold_not_reserved",
  "hold_expired",
  "budget_blocked",
] as const;
export type HoldErrorCode = (typeof HOLD_ERROR_CODES)[number];

export class HoldError extends Error {
  constructor(
    readonly code: HoldErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "HoldError";
  }
}

/** The code a database error starts with, if it is one of ours; anything else is rethrown as is. */
function asHoldError(e: unknown): unknown {
  for (let x: unknown = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++) {
    const code = HOLD_ERROR_CODES.find((c) => (x).message.startsWith(`${c}:`));
    if (code !== undefined) return new HoldError(code, { cause: e });
  }
  return e;
}

/**
 * RESERVED → PENDING for one cost operation of the session's org (`start_call`). Throws
 * {@link HoldError}; the transaction is then aborted, as after any failed statement.
 */
export async function startCall(tx: Db, operationId: string): Promise<void> {
  try {
    await tx.execute(sql`select start_call(${operationId}::uuid)`);
  } catch (e) {
    throw asHoldError(e);
  }
}

/**
 * RESERVED → RELEASED with a reason (`release_hold`). False when the hold was already released
 * (nothing is written). Throws {@link HoldError} for a hold that is PENDING or later.
 */
export async function releaseHold(tx: Db, operationId: string, reason: string): Promise<boolean> {
  try {
    const result: unknown = await tx.execute(
      sql`select release_hold(${operationId}::uuid, ${reason}) as released`,
    );
    const { rows } = result as { rows: { released: boolean }[] };
    return rows[0]?.released === true;
  } catch (e) {
    throw asHoldError(e);
  }
}

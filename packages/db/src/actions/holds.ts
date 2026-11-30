import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { costReservations, modelOperations } from "../schema.js";

const rows = async <T>(db: Db, query: ReturnType<typeof sql>): Promise<T[]> => {
  const result: unknown = await db.execute(query);
  return Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;
};

/** SQLSTATEs of the cost write paths (migration 0033). */
export const HOLD_ERRORS = {
  /** No such operation for this org (another tenant's operation reads the same). */
  notFound: "LRH00",
  /** The hold's `expires_at` has passed. */
  expired: "LRH01",
  /** The budget is blocked (an overage; only an operator clears it). */
  budgetBlocked: "LRH02",
  /** The hold is not RESERVED any more. */
  notReserved: "LRH03",
} as const;

export interface ActionHoldInput {
  readonly orgId: string;
  /** A delegated action of this org. One operation per action. */
  readonly actionId: string;
  readonly budgetId: string;
  /** The estimate in integer micro-units of `currency`; 0 is valid and explicit (ADR-007 §2.6). */
  readonly amountMicros: bigint;
  readonly currency: string;
  /** When the hold lapses if no execution token is issued. */
  readonly expiresAt: Date;
}

/**
 * The budget hold of a delegated action (ADR-007 §2.2 step 1): one `action` cost operation and
 * its reservation, in the caller's transaction (the propose transaction, under `withOrg`). The
 * reservation insert is the reserve step: it fails with `budget_exceeded` or `budget_blocked`
 * (check_violation) and refuses a budget of another currency; nothing is converted.
 */
export async function reserveActionHold(
  tx: Db,
  input: ActionHoldInput,
): Promise<{ operationId: string; reservationId: string }> {
  const [op] = await tx
    .insert(modelOperations)
    .values({
      orgId: input.orgId,
      kind: "action",
      actionId: input.actionId,
      currency: input.currency,
      costCapMicros: input.amountMicros,
    })
    .returning({ id: modelOperations.id });
  if (op === undefined) throw new Error("operation insert returned no row");
  const [res] = await tx
    .insert(costReservations)
    .values({
      orgId: input.orgId,
      budgetId: input.budgetId,
      operationId: op.id,
      amountMicros: input.amountMicros,
      expiresAt: input.expiresAt,
    })
    .returning({ id: costReservations.id });
  if (res === undefined) throw new Error("reservation insert returned no row");
  return { operationId: op.id, reservationId: res.id };
}

/**
 * RESERVED → PENDING: the call (or the customer's execution) starts. Under `withOrg`. Throws a
 * database error whose SQLSTATE is one of `HOLD_ERRORS` when the hold cannot start.
 */
export async function startCall(tx: Db, operationId: string): Promise<void> {
  await tx.execute(sql`select start_call(${operationId}::uuid)`);
}

/**
 * RESERVED → RELEASED with a reason. False when the hold was already released (nothing is
 * written); a hold that is PENDING or later is refused (`HOLD_ERRORS.notReserved`).
 */
export async function releaseHold(tx: Db, operationId: string, reason: string): Promise<boolean> {
  const [r] = await rows<{ released: boolean }>(
    tx,
    sql`select release_hold(${operationId}::uuid, ${reason}) as released`,
  );
  return r?.released === true;
}

// LEV-012 S6b (migration 0055; docs/lev-012/spec.md §8.1; ADR-004b §2–§3): the provider's
// documented rejection and the operator's decision about an unknown outcome. Both run inside
// the caller's transaction, with the org already set (withOrg). Reconciliation has no wrapper:
// no runtime role may call it.
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/** Why the database refused. An operation of another tenant is `operation_not_found`. */
export const SETTLEMENT_ERROR_CODES = [
  "operation_not_found",
  "rejection_invalid",
  "settle_invalid",
  "hold_not_pending",
  /** An `action` operation whose execution is still DISPATCHING: its report or token expiry comes first. */
  "outcome_not_unknown",
] as const;
export type SettlementErrorCode = (typeof SETTLEMENT_ERROR_CODES)[number];

export class SettlementError extends Error {
  constructor(
    readonly code: SettlementErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "SettlementError";
  }
}

function asSettlementError(e: unknown): unknown {
  for (let x: unknown = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++) {
    const code = SETTLEMENT_ERROR_CODES.find((c) => x.message.startsWith(`${c}:`));
    if (code !== undefined) return new SettlementError(code, { cause: e });
  }
  return e;
}

/** The statuses with which a provider documents that it charged nothing (ADR-004b §2). */
export const PROVIDER_REJECTION_STATUSES = [400, 401, 403, 404, 413, 429] as const;

/**
 * PENDING → RELEASED for a `generate` operation the provider refused
 * (`record_provider_rejection`). Returns false when the hold was already released. Throws
 * {@link SettlementError}; the transaction is then aborted.
 */
export async function recordProviderRejection(
  tx: Db,
  operationId: string,
  httpStatus: number,
  errorClass: string,
): Promise<boolean> {
  try {
    const r: unknown = await tx.execute(
      sql`select record_provider_rejection(${operationId}::uuid, ${httpStatus}::integer, ${errorClass}) as released`,
    );
    return (r as { rows: { released: boolean }[] }).rows[0]?.released === true;
  } catch (e) {
    throw asSettlementError(e);
  }
}

export const OPERATOR_SETTLEMENTS = ["not_charged", "charged_at_cap"] as const;

export interface OperatorSettlement {
  readonly operationId: string;
  /** The signed-in user: from the session, never from the request body (rule 2). */
  readonly userId: string;
  readonly decision: (typeof OPERATOR_SETTLEMENTS)[number];
  readonly note: string;
}

/**
 * A person settles a PENDING hold whose outcome is unknown (`operator_settle_unknown`):
 * released, or charged at the hold. Throws {@link SettlementError}; a user who is not of the
 * operation's org gets `operation_not_found`.
 */
export async function settleUnknown(tx: Db, s: OperatorSettlement): Promise<void> {
  try {
    await tx.execute(
      sql`select operator_settle_unknown(${s.operationId}::uuid, ${s.userId}::uuid, ${s.decision}, ${s.note})`,
    );
  } catch (e) {
    throw asSettlementError(e);
  }
}

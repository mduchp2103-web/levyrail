// LEV-012 S6a (migration 0054; docs/lev-012/spec.md §8.1; ADR-004b §2): the provider's usage of
// a `generate` operation. Runs inside the caller's transaction, with the org already set
// (withOrg): the function takes the tenant from the session, never from an argument.
// The usage an executor reports for an `action` operation has no wrapper here: its only caller
// is the result report (S7), inside the database.
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/** Why the database refused usage. An operation of another tenant is `operation_not_found`. */
export const USAGE_ERROR_CODES = [
  "operation_not_found",
  "usage_invalid",
  "hold_not_pending",
] as const;
export type UsageErrorCode = (typeof USAGE_ERROR_CODES)[number];

export class UsageError extends Error {
  constructor(
    readonly code: UsageErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "UsageError";
  }
}

export const USAGE_OUTCOMES = ["metered", "duplicate", "mismatch"] as const;
/**
 * `metered`: recorded and priced now. `duplicate`: the same request id with the same numbers
 * was already recorded for this operation. `mismatch`: the id or the operation already has
 * other usage; nothing changed but a `usage_mismatch` alert.
 */
export type UsageOutcome = (typeof USAGE_OUTCOMES)[number];

export interface ProviderUsage {
  readonly operationId: string;
  readonly providerRequestId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * Records the provider's usage once and meters it exactly (`record_usage`): PENDING → METERED,
 * with an overage entry and a blocked budget when it is above the hold. Throws
 * {@link UsageError}; the transaction is then aborted, as after any failed statement.
 */
export async function recordUsage(tx: Db, u: ProviderUsage): Promise<UsageOutcome> {
  let r: unknown;
  try {
    r = await tx.execute(
      sql`select record_usage(${u.operationId}::uuid, ${u.providerRequestId}, ${u.inputTokens}::integer, ${u.outputTokens}::integer) as outcome`,
    );
  } catch (e) {
    for (let x: unknown = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++) {
      const code = USAGE_ERROR_CODES.find((c) => x.message.startsWith(`${c}:`));
      if (code !== undefined) throw new UsageError(code, { cause: e });
    }
    throw e;
  }
  const out = (r as { rows: { outcome: unknown }[] }).rows[0]?.outcome;
  const known = USAGE_OUTCOMES.find((o) => o === out);
  if (known === undefined) throw new Error("record_usage: the database returned no outcome");
  return known;
}

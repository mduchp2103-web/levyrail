// LEV-012 S6b (migration 0055; docs/lev-012/spec.md §8.1; ADR-004b §2–§3): the provider's
// documented rejection and the operator's decision about an unknown outcome. Both run inside
// the caller's transaction, with the org already set (withOrg). Reconciliation has no wrapper:
// no runtime role may call it.
import { rational, roundToScale, sum } from "@levyrail/money";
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
  /** ADR-004d §2.1: a person of the org without the role `owner`. */
  "not_owner",
  "block_not_found",
  "clear_invalid",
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

export interface StoredSettlement {
  readonly decision: (typeof OPERATOR_SETTLEMENTS)[number];
  readonly costStatus: "RELEASED" | "METERED";
  readonly note: string;
  readonly decidedAt: Date;
  readonly decidedByUserId: string;
}

/**
 * The decision a person took about an operation of the org of the session; null when a report settled
 * it, or nobody did, or the org has no such operation.
 */
export async function storedSettlement(
  tx: Db,
  operationId: string,
): Promise<StoredSettlement | null> {
  const r: unknown = await tx.execute(
    sql`select e.reason, e.to_status, e.data->>'note' as note, e.occurred_at::text as at, e.actor_user_id
          from cost_events e
         where e.operation_id = ${operationId}::uuid and e.org_id = app_current_org_id()
           and e.from_status = 'PENDING' and e.actor_kind = 'user'`,
  );
  const row = (
    r as {
      rows: {
        reason: string;
        to_status: "RELEASED" | "METERED";
        note: string | null;
        at: string;
        actor_user_id: string;
      }[];
    }
  ).rows[0];
  if (row === undefined) return null;
  return {
    decision: row.reason === "operator_charged_at_cap" ? "charged_at_cap" : "not_charged",
    costStatus: row.to_status,
    note: row.note ?? "",
    decidedAt: new Date(row.at),
    decidedByUserId: row.actor_user_id,
  };
}

/**
 * Whether the hold of an operation of the session's org is still open. After `hold_not_pending` it is
 * one whose call has not started, or started since that answer: in both nothing was settled.
 */
export async function holdStillOpen(tx: Db, operationId: string): Promise<boolean> {
  const r: unknown = await tx.execute(
    sql`select 1 from cost_reservations h
         where h.operation_id = ${operationId}::uuid and h.org_id = app_current_org_id()
           and h.status IN ('RESERVED', 'PENDING')`,
  );
  return (r as { rows: unknown[] }).rows.length > 0;
}

export interface ClearedBlock {
  readonly blockId: string;
  readonly clearedAt: Date;
  readonly clearedByUserId: string;
  readonly note: string;
  /** False while another block of the same budget stands. */
  readonly budgetOpen: boolean;
}

/**
 * An owner clears one block of a budget (`clear_budget_block`, ADR-004d §2.2 point 3). A block that is
 * cleared already gives its stored clearing. Throws {@link SettlementError}.
 */
export async function clearBudgetBlock(
  tx: Db,
  c: { readonly blockId: string; readonly userId: string; readonly note: string },
): Promise<ClearedBlock> {
  try {
    const r: unknown = await tx.execute(
      sql`select block_id, cleared_at::text as at, cleared_by, note, budget_open
            from clear_budget_block(${c.blockId}::uuid, ${c.userId}::uuid, ${c.note})`,
    );
    const row = (
      r as {
        rows: {
          block_id: string;
          at: string;
          cleared_by: string;
          note: string;
          budget_open: boolean;
        }[];
      }
    ).rows[0];
    if (row === undefined) throw new Error("clear_budget_block: the database returned no row");
    return {
      blockId: row.block_id,
      clearedAt: new Date(row.at),
      clearedByUserId: row.cleared_by,
      note: row.note,
      budgetOpen: row.budget_open,
    };
  } catch (e) {
    throw asSettlementError(e);
  }
}

export interface OpenBlock {
  readonly blockId: string;
  readonly currency: string;
  readonly sandbox: boolean;
  readonly since: Date;
  readonly reason: string;
  readonly operationId: string | null;
  readonly actionId: string | null;
}

/** The blocks now in force in the org of the session, oldest first (ADR-004d §2.2 point 1). */
export async function openBudgetBlocks(tx: Db): Promise<OpenBlock[]> {
  const r: unknown = await tx.execute(
    sql`select e.id, b.currency, b.sandbox, e.occurred_at::text as since, e.reason, e.operation_id, o.action_id
          from budget_events e
          join budgets b on b.id = e.budget_id
          left join model_operations o on o.id = e.operation_id
         where e.org_id = app_current_org_id() and e.kind = 'blocked' and e.occurred_at >= b.blocked_at
           and not exists (select 1 from budget_events c where c.block_id = e.id)
         order by e.occurred_at, e.id`,
  );
  return (
    r as {
      rows: {
        id: string;
        currency: string;
        sandbox: boolean;
        since: string;
        reason: string;
        operation_id: string | null;
        action_id: string | null;
      }[];
    }
  ).rows.map((x) => ({
    blockId: x.id,
    currency: x.currency,
    sandbox: x.sandbox,
    since: new Date(x.since),
    reason: x.reason,
    operationId: x.operation_id,
    actionId: x.action_id,
  }));
}

export interface HeldCost {
  readonly operationId: string;
  readonly actionId: string | null;
  readonly actionType: string | null;
  readonly currency: string;
  readonly sandbox: boolean;
  readonly heldMicros: bigint;
  /** The exact sum metered so far, rounded up to a whole micro-unit for display; null when nothing was, which is not zero (rule 7). */
  readonly meteredMicros: bigint | null;
  /** ISO, to the microsecond: with `operationId` the place of the next page. */
  readonly since: string;
  readonly reason: "no_cost_reported" | "usage_held_elsewhere";
}

/**
 * The held costs a person can settle now, oldest first, one page (ADR-004d §2.2 point 1): not an
 * action whose execution is open, not a generation call of the last hour. `after` is the last row read.
 */
export async function heldCosts(
  tx: Db,
  page: {
    readonly limit: number;
    readonly after?: Pick<HeldCost, "since" | "operationId"> | undefined;
  },
): Promise<HeldCost[]> {
  const after =
    page.after === undefined
      ? sql`true`
      : sql`(p.since, o.id) > (${page.after.since}::timestamptz, ${page.after.operationId}::uuid)`;
  const r: unknown = await tx.execute(
    sql`select o.id, o.action_id, a.type, b.currency, b.sandbox, r.amount_micros::text as held,
               (select json_agg(json_build_array(ce.amount_num::text, ce.amount_den::text)) from cost_entries ce
                 where ce.operation_id = o.id and ce.kind = 'metered') as metered,
               to_char(p.since at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as since,
               exists (select 1 from cost_alerts ca
                        where ca.operation_id = o.id and ca.kind = 'usage_held_elsewhere') as elsewhere
          from cost_reservations r
          join model_operations o on o.id = r.operation_id
          join budgets b on b.id = r.budget_id
          left join actions a on a.id = o.action_id
          cross join lateral (select min(e.recorded_at) as since from cost_events e
                               where e.operation_id = o.id and e.to_status = 'PENDING') p
         where r.org_id = app_current_org_id() and r.status = 'PENDING'
           and (o.kind <> 'action' or a.execution_status <> 'DISPATCHING')
           and (o.kind <> 'generate' or p.since <= clock_timestamp() - interval '1 hour')
           and ${after}
         order by p.since, o.id limit ${page.limit}`,
  );
  return (
    r as {
      rows: {
        id: string;
        action_id: string | null;
        type: string | null;
        currency: string;
        sandbox: boolean;
        held: string;
        metered: [num: string, den: string][] | null;
        since: string;
        elsewhere: boolean;
      }[];
    }
  ).rows.map((x) => ({
    operationId: x.id,
    actionId: x.action_id,
    actionType: x.type,
    currency: x.currency,
    sandbox: x.sandbox,
    heldMicros: BigInt(x.held),
    meteredMicros:
      x.metered === null
        ? null
        : roundToScale(sum(x.metered.map(([n, d]) => rational(BigInt(n), BigInt(d)))), 0, "up").num,
    since: x.since,
    reason: x.elsewhere ? "usage_held_elsewhere" : "no_cost_reported",
  }));
}

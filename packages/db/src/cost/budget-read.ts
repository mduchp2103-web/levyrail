// LEV-012 §11 (ADR-007 §2.7; docs/api-spec-v1.md §4.4): the budget read. One statement, one
// snapshot, nothing locked, nothing written. The arithmetic is that of the reserve step
// (`check_reservation_start`, migration 0050), so the answer agrees with what a propose may hold.
import { rational, roundToScale } from "@levyrail/money";
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

export interface BudgetReading {
  readonly budgetId: string;
  readonly currency: string;
  /** The UTC month of the read: start inclusive, end exclusive. */
  readonly periodStart: Date;
  readonly periodEnd: Date;
  readonly limitMicros: bigint;
  /** Rounded up to a whole micro-unit. */
  readonly spentMicros: bigint;
  readonly heldMicros: bigint;
  /** `limit − held − spent`, rounded down; negative after an overage. */
  readonly availableMicros: bigint;
  /** Null when the budget is not blocked. */
  readonly blockedReason: string | null;
}

interface Row {
  id: string;
  currency: string;
  limit_micros: string;
  blocked_reason: string | null;
  m0: string;
  m1: string;
  held: string;
  /** `[denominator, sum of numerators]` per distinct denominator. */
  spent: [string, string][];
}

/** ⌈num / den⌉ for den > 0, through packages/money (CLAUDE.md rule 1). */
function ceilDiv(num: bigint, den: bigint): bigint {
  const r = roundToScale(rational(num, den), 0, "up");
  return r.num / r.den;
}

/**
 * The budget of the session's org (`withOrg`; never an argument) in `currency`, or its only
 * budget when none is named. `currency_required`: the org has more than one and none was named.
 */
export async function readBudget(
  tx: Db,
  currency?: string,
): Promise<BudgetReading | "not_found" | "currency_required"> {
  const result: unknown = await tx.execute(sql`
    WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS t),
    m AS (
      SELECT t,
             date_trunc('month', t AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS m0,
             (date_trunc('month', t AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC' AS m1
        FROM clock
    )
    SELECT b.id, b.currency, b.limit_micros::text AS limit_micros, b.blocked_reason,
           to_char(m.m0 AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS m0,
           to_char(m.m1 AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS m1,
           (SELECT coalesce(sum(cr.amount_micros) FILTER (
                     WHERE (cr.status = 'RESERVED' AND cr.expires_at > m.t)
                        OR cr.status = 'PENDING'), 0)::text
              FROM cost_reservations cr WHERE cr.budget_id = b.id) AS held,
           (SELECT coalesce(json_agg(json_build_array(x.den::text, x.num::text)), '[]'::json)
              FROM (
                WITH month_entries AS (
                  SELECT ce.operation_id, ce.kind, ce.amount_num, ce.amount_den
                    FROM cost_entries ce
                    JOIN cost_reservations cr ON cr.operation_id = ce.operation_id
                   WHERE cr.budget_id = b.id AND ce.kind <> 'overage'
                     AND ce.occurred_at >= m.m0 AND ce.occurred_at < m.m1
                ), per_operation AS (
                  SELECT operation_id, bool_or(kind = 'reconciled') AS has_reconciled
                    FROM month_entries GROUP BY operation_id
                )
                SELECT me.amount_den AS den, sum(me.amount_num) AS num
                  FROM month_entries me JOIN per_operation po USING (operation_id)
                 WHERE me.kind = 'adjustment'
                    OR me.kind = CASE WHEN po.has_reconciled THEN 'reconciled' ELSE 'metered' END
                 GROUP BY me.amount_den
              ) x) AS spent
      FROM budgets b CROSS JOIN m
     WHERE b.org_id = nullif(current_setting('app.org_id', true), '')::uuid
       AND b.period = 'month'
       AND NOT b.sandbox
       AND (${currency ?? null}::text IS NULL OR b.currency = ${currency ?? null}::text)
     ORDER BY b.currency
     LIMIT 2`);
  const { rows } = result as { rows: Row[] };
  const [row, second] = rows;
  if (row === undefined) return "not_found";
  if (second !== undefined) return "currency_required";
  // The exact sum of the month's entries as one fraction, then one rounding.
  let num = 0n;
  let den = 1n;
  for (const [d, n] of row.spent) {
    const dd = BigInt(d);
    num = num * dd + BigInt(n) * den;
    den *= dd;
  }
  const limitMicros = BigInt(row.limit_micros);
  const heldMicros = BigInt(row.held);
  // A net credit buys no room above the limit: the reserve step floors spent at 0 (0055).
  if (num < 0n) [num, den] = [0n, 1n];
  const spentMicros = ceilDiv(num, den);
  return {
    budgetId: row.id,
    currency: row.currency,
    periodStart: new Date(row.m0),
    periodEnd: new Date(row.m1),
    limitMicros,
    spentMicros,
    heldMicros,
    availableMicros: limitMicros - heldMicros - spentMicros,
    blockedReason: row.blocked_reason,
  };
}

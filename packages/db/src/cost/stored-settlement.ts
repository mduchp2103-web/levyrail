import { rational, roundToScale, sum } from "@levyrail/money";
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import type { OperatorSettlement } from "./settlement.js";

/** The decision a person took about a held cost, as the database stores it (ADR-004d §2.2). */
export interface StoredSettlement {
  readonly decision: OperatorSettlement["decision"];
  readonly status: "RELEASED" | "METERED";
  /** All that is metered on the operation, rounded up to a whole micro-unit; null when released. */
  readonly meteredMicros: bigint | null;
  readonly currency: string;
  readonly note: string;
  readonly settledAt: Date;
}

const DECISION: Readonly<Record<string, OperatorSettlement["decision"]>> = {
  operator_not_charged: "not_charged",
  operator_rest_not_charged: "not_charged",
  operator_charged_at_cap: "charged_at_cap",
};

/**
 * The person's decision about an operation of the session's org; null when nobody decided: the
 * operation is unknown here, still held, or a report set its cost.
 */
export async function storedSettlement(
  tx: Db,
  operationId: string,
): Promise<StoredSettlement | null> {
  const r: unknown = await tx.execute(sql`
    select e.reason, e.to_status, e.data->>'note' as note, e.occurred_at::text as at, b.currency,
           (select coalesce(json_agg(json_build_array(c.amount_num::text, c.amount_den::text)), '[]')
              from cost_entries c
             where c.operation_id = e.operation_id and c.org_id = e.org_id and c.kind = 'metered') as entries
      from cost_events e
      join cost_reservations h on h.operation_id = e.operation_id and h.org_id = e.org_id
      join budgets b on b.id = h.budget_id
     where e.operation_id = ${operationId}::uuid and e.org_id = app_current_org_id()
       and e.actor_kind = 'user' and e.reason in ('operator_not_charged', 'operator_rest_not_charged', 'operator_charged_at_cap')
     order by e.seq desc limit 1`);
  const row = (
    r as {
      rows: {
        reason: string;
        to_status: string;
        note: string;
        at: string;
        currency: string;
        entries: [string, string][];
      }[];
    }
  ).rows[0];
  if (row === undefined) return null;
  const decision = DECISION[row.reason];
  if (decision === undefined || (row.to_status !== "RELEASED" && row.to_status !== "METERED"))
    throw new Error("storedSettlement: unexpected event");
  const metered = roundToScale(
    sum(row.entries.map(([n, d]) => rational(BigInt(n), BigInt(d)))),
    0,
    "up",
  );
  return {
    decision,
    status: row.to_status,
    meteredMicros: row.to_status === "RELEASED" ? null : metered.num / metered.den,
    currency: row.currency,
    note: row.note,
    settledAt: new Date(row.at),
  };
}

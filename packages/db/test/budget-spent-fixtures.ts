// Fixtures of the running total of a budget's month (0112, ADR-004c), shared by
// budget-spent-months.pg.test.ts and budget-spent-months-upgrade.pg.test.ts.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  type Db,
  costEntries,
  costEvents,
  costReservations,
  modelOperations,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, hex } from "./action-fixtures.js";
import { queryRows } from "./pg.js";

const HOUR = 3_600_000;

/** One tenant with its budget, as both test files set it up. */
export type SpentTenant = Tenant & { budget: string };

export function spentKit<K extends string>(
  db: () => { admin: Db; app: Db },
  ten: Record<K, SpentTenant>,
) {
  let n = 0;
  /** A delegated action's operation and its hold, as the app (the reserve step runs). */
  const hold = (k: K, cap: bigint) =>
    withOrg(db().app, ten[k].org, async (tx) => {
      const key = `s${String(++n)}`;
      // Raw SQL naming only the columns set here: the upgrade test runs this on a schema stopped
      // before 0112, which lacks the columns later migrations add to actions (ADR-020's 0145).
      const [a] = await queryRows<{ id: string }>(
        tx,
        sql`
        insert into actions (id, org_id, type, agent_id, idempotency_key, fingerprint, target_kind,
          execution_mode, snapshot_schema, snapshot_hash, expires_at)
        values (${randomUUID()}, ${ten[k].org}, 'http.request', ${ten[k].agent}, ${key}, ${hex(key)}, 'generic',
          'delegated', 'levyrail.action.v1', ${hex(`snap:${key}`)},
          ${new Date(T0.getTime() + HOUR).toISOString()}::timestamptz)
        returning id`,
      );
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          kind: "action",
          actionId: a?.id ?? "",
          currency: "USD",
          costCapMicros: cap,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: ten[k].budget,
        operationId: op?.id ?? "",
        amountMicros: cap,
        expiresAt: new Date(Date.now() + HOUR),
      });
      return op?.id ?? "";
    });
  const pending = async (k: K, cap = 1_000n) => {
    const op = await hold(k, cap);
    await db().admin.insert(costEvents).values({
      orgId: ten[k].org,
      operationId: op,
      fromStatus: "RESERVED",
      toStatus: "PENDING",
      occurredAt: new Date(),
    });
    return op;
  };
  const entry = (k: K, op: string, num: bigint, den: bigint, over: Record<string, unknown> = {}) =>
    db()
      .admin.insert(costEntries)
      .values({
        orgId: ten[k].org,
        operationId: op,
        kind: "metered",
        amountNum: num,
        amountDen: den,
        currency: "USD",
        sourceRef: `fixture:${String(++n)}`,
        occurredAt: new Date(),
        ...over,
      });
  /** PENDING → METERED by an operator's charge at the cap, with its entry (as budget-read does). */
  const meter = (k: K, op: string, num: bigint, at: Date) =>
    db().admin.transaction(async (tx) => {
      const id = crypto.randomUUID();
      // What was metered already counts once: the entry is the rest of the cap, none at 0 (ADR-004d §2.4).
      const [m] = await queryRows<{ num: string; den: string }>(
        tx,
        sql`with s as (select coalesce(sum(amount_num * (27720 / amount_den)), 0) as n from cost_entries
              where operation_id = ${op}::uuid and kind = 'metered')
            select (n / gcd(n, 27720))::bigint::text as num, (27720 / gcd(n, 27720))::bigint::text as den from s`,
      );
      const den = BigInt(m?.den ?? "1");
      const rest = num * den - BigInt(m?.num ?? "0");
      if (rest > 0n)
        await tx.insert(costEntries).values({
          orgId: ten[k].org,
          operationId: op,
          kind: "metered",
          amountNum: rest,
          amountDen: den,
          currency: "USD",
          sourceRef: `operator:${id}`,
          occurredAt: at,
        });
      await tx.insert(costEvents).values({
        id,
        orgId: ten[k].org,
        operationId: op,
        fromStatus: "PENDING",
        toStatus: "METERED",
        occurredAt: new Date(),
        actorKind: "user",
        actorUserId: ten[k].user,
        reason: "operator_charged_at_cap",
        data: { note: "fixture" },
      });
    });
  return { hold, pending, entry, meter };
}

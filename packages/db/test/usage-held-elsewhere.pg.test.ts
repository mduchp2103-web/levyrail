// REAL POSTGRES: C-4 (hard rule 7). A self-reported usage item whose provider request id is
// already held by a usage row of ANOTHER operation of the org is not metered on that row: the
// reporting operation's hold stays PENDING (still counted against the budget) and a cost alert
// keeps the item for an operator. The same id twice in one report of one operation is a plain
// duplicate, metered once, as before. Two orgs, two agents in org A.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionAgents,
  actions,
  budgets,
  costReservations,
  modelOperations,
  startCall,
  withOrg,
} from "../src/index.js";
import { T0, hex } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
type K = "A" | "B";

describePg("usage held by another operation (C-4, real Postgres)", () => {
  let pgx: FreshPostgres;
  const org = {} as Record<K, string>;
  const budget = {} as Record<K, string>;
  const agents = {} as Record<K, string[]>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      org[k] = await createOrg(pgx.admin, k);
      agents[k] = [];
      for (const name of ["victim", "sibling"]) {
        const [a] = await pgx.admin
          .insert(actionAgents)
          .values({ orgId: org[k], name })
          .returning();
        agents[k].push(a?.id ?? "");
      }
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org[k], currency: "USD", limitMicros: 1_000_000n })
        .returning();
      budget[k] = b?.id ?? "";
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** The PENDING operation of a delegated action of agent `who`, with its hold of `cap`. */
  const act = (k: K, who: 0 | 1, cap: bigint) =>
    withOrg(pgx.app, org[k], async (tx) => {
      const key = `held${String(++n)}`;
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: org[k],
          type: "http.request",
          agentId: agents[k][who] ?? "",
          idempotencyKey: key,
          fingerprint: hex(key),
          targetKind: "generic",
          executionMode: "delegated",
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${key}`),
          expiresAt: new Date(T0.getTime() + HOUR),
        })
        .returning();
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: org[k],
          kind: "action",
          actionId: a?.id ?? "",
          currency: "USD",
          costCapMicros: cap,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: org[k],
        budgetId: budget[k],
        operationId: op?.id ?? "",
        amountMicros: cap,
        expiresAt: new Date(Date.now() + HOUR),
      });
      await startCall(tx, op?.id ?? "");
      return op?.id ?? "";
    });
  const item = (id: string, amount: string) => ({
    provider: "acme-llm",
    provider_request_id: id,
    amount_micros: amount,
  });
  /** As report_execution_result calls it: the owner's rights, the tenant of the session. */
  const report = (k: K, op: string, items: unknown[], db: Db = pgx.admin) =>
    withOrg(db, org[k], (tx) =>
      queryRows<{ provider_request_id: string; status: string }>(
        tx,
        sql`select * from record_reported_usage(${op}::uuid, ${JSON.stringify(items)}::jsonb)`,
      ),
    );
  const state = async (op: string) => {
    const [o] = await queryRows<{ s: string }>(
      pgx.admin,
      sql`select o.cost_status || '/' || r.status as s
          from model_operations o join cost_reservations r on r.operation_id = o.id where o.id = ${op}`,
    );
    const entries = await queryRows<{ e: string }>(
      pgx.admin,
      sql`select kind || ' ' || amount_num::text as e from cost_entries where operation_id = ${op} order by kind, amount_num`,
    );
    const alerts = await queryRows<{ kind: string; data: unknown }>(
      pgx.admin,
      sql`select kind, data from cost_alerts where operation_id = ${op}`,
    );
    return { status: o?.s, entries: entries.map((x) => x.e), alerts };
  };

  it("a sibling's 0 on the victim's request id: the victim's 900000 is not metered on it; the hold stays PENDING with an alert", async () => {
    const sibling = await act("A", 1, 1n);
    expect((await report("A", sibling, [item("req-victim", "0")])).map((r) => r.status)).toEqual([
      "recorded",
    ]);
    expect((await state(sibling)).status).toBe("METERED/METERED");

    const victim = await act("A", 0, 100_000n);
    await report("A", victim, [item("req-victim", "900000"), item("req-own", "50")]);
    const s = await state(victim);
    // Not METERED on the sibling's row: the hold stays PENDING and counted.
    expect(s.status).toBe("PENDING/PENDING");
    // Its own, unheld item is metered; the held one is not.
    expect(s.entries).toEqual(["metered 50"]);
    // One alert keeps the held item, its amount as reported, for an operator.
    expect(s.alerts).toHaveLength(1);
    expect(s.alerts[0]?.kind).toBe("usage_held_elsewhere");
    expect(JSON.stringify(s.alerts[0]?.data)).toContain('"900000"');
    expect(JSON.stringify(s.alerts[0]?.data)).toContain("req-victim");
    // The pending hold is still counted: the budget's free amount is not back to 1,000,000 - 0.
    const [free] = await queryRows<{ pending: string }>(
      pgx.admin,
      sql`select coalesce(sum(amount_micros), 0)::text as pending from cost_reservations
          where budget_id = ${budget.A} and status = 'PENDING'`,
    );
    expect(free?.pending).toBe("100000");

    // Org B with the same request id: its own key, recorded and metered.
    const b = await act("B", 0, 100_000n);
    expect((await report("B", b, [item("req-victim", "50000")])).map((r) => r.status)).toEqual([
      "recorded",
    ]);
    expect(await state(b)).toEqual({
      status: "METERED/METERED",
      entries: ["metered 50000"],
      alerts: [],
    });
  });

  it("the victim's operation cannot be reported a second time while its hold waits for an operator", async () => {
    const sibling = await act("A", 1, 1n);
    await report("A", sibling, [item("req-twice", "0")]);
    const victim = await act("A", 0, 100_000n);
    await report("A", victim, [item("req-twice", "700")]);
    const before = await state(victim);
    await expect(report("A", victim, [item("req-other", "1")])).rejects.toSatisfy((e) => {
      for (let x: unknown = e; x instanceof Error; x = x.cause)
        if (/hold_not_pending: this operation's usage is already reported/.test(x.message))
          return true;
      return false;
    });
    expect(await state(victim)).toEqual(before);
  });

  it("the same request id twice in one report of one operation stays a duplicate, metered once, with no alert", async () => {
    const op = await act("A", 0, 1_000n);
    expect(
      (await report("A", op, [item("req-same", "300"), item("req-same", "300")])).map(
        (r) => r.status,
      ),
    ).toEqual(["recorded", "duplicate"]);
    expect(await state(op)).toEqual({
      status: "METERED/METERED",
      entries: ["metered 300"],
      alerts: [],
    });
  });

  it("held items and recorded items above the hold: the overage still blocks the budget", async () => {
    const sibling = await act("B", 1, 1n);
    await report("B", sibling, [item("req-over", "0")]);
    const victim = await act("B", 0, 100n);
    await report("B", victim, [item("req-over", "900000"), item("req-over-own", "500")]);
    const s = await state(victim);
    expect(s.status).toBe("PENDING/PENDING");
    expect(s.entries).toEqual(["metered 500", "overage 400"]);
    const [o] = await queryRows<{ over: boolean; reason: string | null }>(
      pgx.admin,
      sql`select o.over_estimate as over, b.blocked_reason as reason
          from model_operations o, budgets b where o.id = ${victim} and b.id = ${budget.B}`,
    );
    // The budget is blocked now; over_estimate changes only with the METERED event, which waits
    // for an operator's settlement of the held hold.
    expect(o).toEqual({ over: false, reason: "overage" });
    // A's budget is not touched by B's overage.
    const [a] = await queryRows<{ reason: string | null }>(
      pgx.admin,
      sql`select blocked_reason as reason from budgets where id = ${budget.A}`,
    );
    expect(a?.reason).toBeNull();
  });
});

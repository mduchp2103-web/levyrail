// REAL POSTGRES: migration 0018 (LEV-004b-1b, ADR-004a §2) under role levyrail_app. Two tenants,
// each with its own site, workflows, budget and operations. The cost axis (cost_events) that
// moves the status columns follows in 0019; here nothing may change a row at all.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, budgets, costReservations, modelOperations, withOrg } from "../src/index.js";
import { type Tenant, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
const HOUR = 3_600_000;
type K = "A" | "B";

describePg("model operations and reservations (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string; wf: string[] }>;
  const used = { A: 0, B: 0 };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 16, org));
      const wf: string[] = [];
      for (let i = 0; i < 16; i++)
        wf.push((await withOrg(app, org, (tx) => workflow(tx, t, `w${String(i)}`))).id);
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 10_000_000n })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "", wf };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const opValues = (k: K, over: Record<string, unknown> = {}) => ({
    orgId: ten[k].org,
    workflowId: ten[k].wf[used[k]++] ?? "",
    provider: "anthropic",
    model: "claude-haiku-5-5",
    priceVersionId: PRICE,
    maxInputTokens: 1_000,
    maxOutputTokens: 4_000,
    costCapMicros: 2_100n,
    ...over,
  });

  /** A new operation of tenant k with its reservation, written by the app in one transaction. */
  async function reserved(k: K, res: Record<string, unknown> = {}) {
    const t = ten[k];
    return withOrg(app, t.org, async (tx) => {
      const [op] = await tx.insert(modelOperations).values(opValues(k)).returning();
      if (op === undefined) throw new Error("no operation");
      await tx.insert(costReservations).values({
        orgId: t.org,
        budgetId: t.budget,
        operationId: op.id,
        amountMicros: 2_100n,
        expiresAt: new Date(Date.now() + HOUR),
        ...res,
      });
      return op.id;
    });
  }
  const statusOf = async (op: string) =>
    (
      await queryRows<{ r: string; o: string; released: boolean; after: boolean }>(
        pgx.admin,
        sql`select r.status as r, o.cost_status as o, r.released_at is not null as released,
                   coalesce(r.released_at >= r.created_at, false) as after
            from cost_reservations r join model_operations o on o.id = r.operation_id
            where o.id = ${op}`,
      )
    )[0];

  it("each tenant reads only its own operations and reservations", async () => {
    await reserved("A");
    await reserved("B");
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ten[k].org, async (tx) => ({
        ops: (await tx.select().from(modelOperations)).map((r) => r.orgId),
        res: (await tx.select().from(costReservations)).map((r) => r.orgId),
      }));
      for (const list of [seen.ops, seen.res]) expect(new Set(list)).toEqual(new Set([ten[k].org]));
    }
  });

  it("the app cannot change or delete rows; the owner cannot bypass the guard either", async () => {
    const op = await reserved("A");
    const asApp = (q: ReturnType<typeof sql>) => withOrg(app, ten.A.org, (tx) => tx.execute(q));
    for (const q of [
      sql`update cost_reservations set status = 'RELEASED' where operation_id = ${op}`,
      sql`update model_operations set cost_status = 'METERED' where id = ${op}`,
      sql`delete from cost_reservations where operation_id = ${op}`,
    ])
      await expectDbError(asApp(q), /permission denied/);
    for (const q of [
      sql`update cost_reservations set amount_micros = 0 where operation_id = ${op}`,
      sql`update cost_reservations set status = 'METERED' where operation_id = ${op}`,
      sql`update model_operations set cost_cap_micros = 1 where id = ${op}`,
      sql`delete from cost_reservations where operation_id = ${op}`,
      sql`delete from model_operations where id = ${op}`,
    ])
      await expectDbError(pgx.admin.execute(q), /changes only through cost_events/);
    expect((await statusOf(op))?.r).toBe("RESERVED");
  });

  it("references to another tenant's workflow, budget or operation are refused", async () => {
    const opB = await reserved("B");
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(costReservations).values({
          orgId: ten.A.org,
          budgetId: ten.A.budget,
          operationId: opB,
          amountMicros: 2_100n,
          expiresAt: new Date(Date.now() + HOUR),
        }),
      ),
      /cross-tenant reference/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(modelOperations).values(opValues("A", { workflowId: ten.B.wf[15] ?? "" })),
      ),
      /cross-tenant reference/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, async (tx) => {
        const [op] = await tx.insert(modelOperations).values(opValues("A")).returning();
        await tx.insert(costReservations).values({
          orgId: ten.A.org,
          budgetId: ten.B.budget,
          operationId: op?.id ?? "",
          amountMicros: 2_100n,
          expiresAt: new Date(Date.now() + HOUR),
        });
      }),
      /cross-tenant reference/,
    );
  });

  it("a reservation holds exactly the cap, in the price currency; an operation always has one", async () => {
    for (const amount of [0n, 1n, 1_000_000_000_000n])
      await expectDbError(
        reserved("A", { amountMicros: amount }),
        /holds exactly the operation's cap/,
      );
    const [eur] = await pgx.admin
      .insert(budgets)
      .values({ orgId: ten.A.org, currency: "EUR", limitMicros: 1_000_000n })
      .returning();
    await expectDbError(reserved("A", { budgetId: eur?.id }), /budget currency differs/);
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(modelOperations).values(opValues("A", { model: "claude-opus-5-5" })),
      ),
      /price version is for another/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) => tx.insert(modelOperations).values(opValues("A"))),
      /has no reservation/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(modelOperations).values(opValues("A", { costStatus: "METERED" })),
      ),
      /starts RESERVED/,
    );
  });
});

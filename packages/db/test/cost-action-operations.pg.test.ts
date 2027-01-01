// REAL POSTGRES: migration 0050 (LEV-012 S4a, docs/lev-012/spec.md §6; ADR-007 §2.6, ADR-004b §1)
// under role levyrail_app. Five tenants without a parent, each with its own site, agent and USD
// budget: A and B (shape, isolation, estimate 0; A also has a EUR budget), C and D (the limit
// under concurrency), E (exact spent), F (the month of an entry).
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actions,
  budgets,
  costEntries,
  costEvents,
  costReservations,
  modelOperations,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, hex, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
const HOUR = 3_600_000;
const LIMITS = {
  A: 100_000_000n,
  B: 100_000_000n,
  C: 5_000_000n,
  D: 5_000_000n,
  E: 1_000_000n,
  F: 1_000n,
};
type K = keyof typeof LIMITS;
const KS = Object.keys(LIMITS) as K[];

describePg("the cost operation of a delegated action (0050, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string }>;
  let eurA = "";
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of KS) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: LIMITS[k] })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "" };
    }
    const [e] = await pgx.admin
      .insert(budgets)
      .values({ orgId: ten.A.org, currency: "EUR", limitMicros: 1_000_000n })
      .returning();
    eurA = e?.id ?? "";
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A delegated generic action of tenant k, inserted in tx. */
  const actionIn = async (tx: Db, k: K): Promise<string> => {
    const key = `a${String(++n)}`;
    const [a] = await tx
      .insert(actions)
      .values({
        orgId: ten[k].org,
        type: "http.request",
        agentId: ten[k].agent,
        idempotencyKey: key,
        fingerprint: hex(key),
        targetKind: "generic",
        executionMode: "delegated",
        snapshotSchema: "levyrail.action.v1",
        snapshotHash: hex(`snap:${key}`),
        expiresAt: new Date(T0.getTime() + HOUR),
      })
      .returning();
    return a?.id ?? "";
  };
  const newAction = (k: K) => withOrg(app, ten[k].org, (tx) => actionIn(tx, k));
  const opValues = (k: K, actionId: string, cap: bigint, over: Record<string, unknown> = {}) => ({
    orgId: ten[k].org,
    kind: "action",
    actionId,
    currency: "USD",
    costCapMicros: cap,
    ...over,
  });
  const reservation = (k: K, op: string, cap: bigint, budget = ten[k].budget) => ({
    orgId: ten[k].org,
    budgetId: budget,
    operationId: op,
    amountMicros: cap,
    expiresAt: new Date(Date.now() + HOUR),
  });
  /** Operation + reservation for an action, in tx. */
  const holdIn = async (tx: Db, k: K, actionId: string, cap: bigint): Promise<string> => {
    const [op] = await tx
      .insert(modelOperations)
      .values(opValues(k, actionId, cap))
      .returning();
    await tx.insert(costReservations).values(reservation(k, op?.id ?? "", cap));
    return op?.id ?? "";
  };
  /** A new delegated action with its hold, as the app, in one transaction. */
  const hold = (k: K, cap: bigint) =>
    withOrg(app, ten[k].org, async (tx) => holdIn(tx, k, await actionIn(tx, k), cap));
  const event = (k: K, op: string, from: string, to: string, over: Record<string, unknown> = {}) =>
    pgx.admin.insert(costEvents).values({
      orgId: ten[k].org,
      operationId: op,
      fromStatus: from,
      toStatus: to,
      occurredAt: new Date(),
      ...over,
    });
  const entry = (k: K, op: string, num: bigint, den: bigint, over: Record<string, unknown> = {}) =>
    pgx.admin.insert(costEntries).values({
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
  const count = async (q: ReturnType<typeof sql>) =>
    Number((await queryRows<{ c: string }>(pgx.admin, q))[0]?.c);

  it("shape: an action operation carries its action and currency and nothing of a model call", async () => {
    const a = await newAction("A");
    const wf = (await withOrg(app, ten.A.org, (tx) => workflow(tx, ten.A, "w-shape"))).id;
    const generate = {
      orgId: ten.A.org,
      workflowId: wf,
      provider: "anthropic",
      model: "claude-haiku-5-5",
      priceVersionId: PRICE,
      maxInputTokens: 1_000_000,
      maxOutputTokens: 4_000,
      costCapMicros: 510_000n,
    };
    const mixes: Record<string, unknown>[] = [
      opValues("A", a, 10n, { workflowId: wf }),
      opValues("A", a, 10n, { provider: "anthropic" }),
      opValues("A", a, 10n, { model: "claude-haiku-5-5" }),
      opValues("A", a, 10n, { priceVersionId: PRICE }),
      opValues("A", a, 10n, { maxInputTokens: 1 }),
      opValues("A", a, 10n, { maxOutputTokens: 1 }),
      opValues("A", a, 10n, { currency: null }),
      opValues("A", a, 10n, { currency: "usd" }),
      opValues("A", a, 10n, { currency: "USDT" }),
      opValues("A", a, 10n, { actionId: null }),
      { ...generate, actionId: a },
      { ...generate, currency: "USD" },
      { ...generate, workflowId: null },
      { ...generate, kind: "action" },
    ];
    for (const values of mixes)
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.insert(modelOperations).values(values as never)),
        /model_operations_shape/,
      );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(modelOperations).values(opValues("A", a, 10n, { kind: "refund" })),
      ),
      // The start trigger runs before the table checks and already refuses an unknown kind.
      /model_operations_kind_known|model_operations: the price version/,
    );
    // A generate operation is what it was (the LEV-004 suites run unchanged beside this file).
    await withOrg(app, ten.A.org, async (tx) => {
      const [op] = await tx.insert(modelOperations).values(generate).returning();
      await tx.insert(costReservations).values(reservation("A", op?.id ?? "", 510_000n));
      expect(op).toMatchObject({ kind: "generate", actionId: null, currency: null });
    });
    expect(
      await count(sql`select count(*) as c from model_operations where action_id = ${a}`),
    ).toBe(0);
  });

  it("an action of another tenant is refused; one operation per action; action and currency never change", async () => {
    const b = await newAction("B");
    await expectDbError(
      withOrg(app, ten.A.org, (tx) => holdIn(tx, "A", b, 10n)),
      /cross-tenant reference/,
    );
    await expectDbError(
      withOrg(app, ten.B.org, async (tx) => {
        await holdIn(tx, "B", b, 10n);
        await holdIn(tx, "B", b, 10n);
      }),
      /model_operations_action_key/,
    );
    const op = await withOrg(app, ten.B.org, (tx) => holdIn(tx, "B", b, 10n));
    await expectDbError(
      withOrg(app, ten.B.org, async (tx) => holdIn(tx, "B", b, 20n)),
      /model_operations_action_key/,
    );
    const other = await newAction("B");
    for (const q of [
      sql`update model_operations set action_id = ${other} where id = ${op}`,
      sql`update model_operations set currency = 'EUR' where id = ${op}`,
      sql`update model_operations set action_id = null, currency = null where id = ${op}`,
    ])
      await expectDbError(pgx.admin.execute(q), /changes only through cost_events/);
    // Each tenant reads only its own operations.
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ten[k].org, (tx) => tx.select().from(modelOperations));
      expect(new Set(seen.map((r) => r.orgId))).toEqual(new Set([ten[k].org]));
    }
    const seenByA = await withOrg(app, ten.A.org, (tx) => tx.select().from(modelOperations));
    expect(seenByA.map((r) => r.id)).not.toContain(op);
  });

  it('estimate "0" is accepted, holds 0 and counts 0; a negative or fractional estimate is refused', async () => {
    // B holds 10 (above) of 100 000 000.
    const zero = await hold("B", 0n);
    const [row] = await queryRows<{ amount: string; status: string }>(
      pgx.admin,
      sql`select amount_micros::text as amount, status from cost_reservations where operation_id = ${zero}`,
    );
    expect(row).toEqual({ amount: "0", status: "RESERVED" });
    await hold("B", LIMITS.B - 10n); // exactly at the limit: the 0 hold took nothing
    await expectDbError(hold("B", 0n), /budget_exceeded/); // a second 0 is refused at a full budget (ADR-004e)
    await expectDbError(hold("B", 1n), /budget_exceeded/);
    const a = await newAction("B");
    await expectDbError(
      withOrg(app, ten.B.org, (tx) => holdIn(tx, "B", a, -1n)),
      /model_operations_sizes/,
    );
    await expectDbError(
      withOrg(app, ten.B.org, (tx) =>
        tx.execute(
          sql`insert into model_operations (id, org_id, kind, action_id, currency, cost_cap_micros)
              values (gen_random_uuid(), ${ten.B.org}, 'action', ${a}, 'USD', 0.5)`,
        ),
      ),
      /model_operations_cost_cap_micros_integer/,
    );
  });

  it("an action operation in another currency than the budget's is refused, and no row stays", async () => {
    const a = await newAction("A");
    const eur = (budget: string) =>
      withOrg(app, ten.A.org, async (tx) => {
        const [op] = await tx
          .insert(modelOperations)
          .values(opValues("A", a, 10n, { currency: "EUR" }))
          .returning();
        await tx.insert(costReservations).values(reservation("A", op?.id ?? "", 10n, budget));
        return op?.id ?? "";
      });
    await expectDbError(eur(ten.A.budget), /budget currency differs/);
    expect(
      await count(sql`select count(*) as c from model_operations where action_id = ${a}`),
    ).toBe(0);
    // The same estimate against A's EUR budget is held there.
    const op = await eur(eurA);
    expect(
      await count(
        sql`select count(*) as c from cost_reservations where operation_id = ${op} and budget_id = ${eurA}`,
      ),
    ).toBe(1);
    // And a USD estimate is refused by the EUR budget.
    const usd = await newAction("A");
    await expectDbError(
      withOrg(app, ten.A.org, async (tx) => {
        const [o] = await tx
          .insert(modelOperations)
          .values(opValues("A", usd, 10n))
          .returning();
        await tx.insert(costReservations).values(reservation("A", o?.id ?? "", 10n, eurA));
      }),
      /budget currency differs/,
    );
    // An entry of an action operation is in the operation's currency.
    await event("A", op, "RESERVED", "PENDING");
    await expectDbError(entry("A", op, 1n, 1n), /not the operation's price currency/);
    await entry("A", op, 1n, 1n, { currency: "EUR" });
  });

  it("budget at the limit: two concurrent proposals whose estimates fit only once → one hold", async () => {
    const both = await Promise.allSettled([hold("C", 3_000_000n), hold("C", 3_000_000n)]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = both.find((r) => r.status === "rejected");
    await expectDbError(Promise.reject(lost?.reason as Error), /budget_exceeded/);
    await hold("D", 3_000_000n); // the other tenant is unaffected
    await expectDbError(hold("C", 2_000_001n), /budget_exceeded/);
    await hold("C", 2_000_000n);
  });

  it("budget at the limit under REPEATABLE READ: one succeeds, the other fails, never both", async () => {
    // D holds 3 000 000 of 5 000 000 (above): 2 000 000 fits once.
    const first = await newAction("D");
    const second = await newAction("D");
    const run = (actionId: string, delayMs: number) =>
      app.transaction(
        async (tx) => {
          await tx.execute(sql`select set_config('app.org_id', ${ten.D.org}, true)`);
          // The snapshot is taken here, before the other transaction's hold commits.
          await tx.execute(sql`select count(*) from cost_reservations`);
          await new Promise((r) => setTimeout(r, delayMs));
          return holdIn(tx, "D", actionId, 2_000_000n);
        },
        { isolationLevel: "repeatable read" },
      );
    const results = await Promise.allSettled([run(first, 0), run(second, 300)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected");
    await expectDbError(
      Promise.reject(lost?.reason as Error),
      /budget_exceeded|could not serialize/,
    );
    expect(
      await count(
        sql`select coalesce(sum(amount_micros), 0)::text as c from cost_reservations
            where budget_id = ${ten.D.budget} and status = 'RESERVED'`,
      ),
    ).toBe(5_000_000);
  });

  it("exact spent: fractions are neither rounded nor dropped; last month, overage and released holds count nothing", async () => {
    // E: limit 1 000 000. Two started operations with estimate 0 carry the metered fixtures
    // (owner-inserted until S6): 1 000 000/3 + 1/3 = 333 333 + 2/3 spent this month.
    const pending = async (cap: bigint) => {
      const op = await hold("E", cap);
      await event("E", op, "RESERVED", "PENDING");
      return op;
    };
    const p1 = await pending(0n);
    const p2 = await pending(0n);
    await entry("E", p1, 1_000_000n, 3n);
    await entry("E", p2, 1n, 3n);
    // 666 667 exceeds by 2/3 of a micro-unit (a floor of the sum would admit it).
    await expectDbError(hold("E", 666_667n), /budget_exceeded/);
    // An entry of an earlier month and an overage annotation are not added.
    await entry("E", p1, 500_000n, 1n, {
      kind: "adjustment",
      occurredAt: new Date(Date.now() - 40 * 24 * HOUR),
    });
    await entry("E", p2, 5n, 1n, { kind: "overage" });
    // 666 666 fits by 1/3 (rounding each entry up would refuse it).
    const h = await hold("E", 666_666n);
    await expectDbError(hold("E", 1n), /budget_exceeded/);
    // A RELEASED hold counts nothing.
    await event("E", h, "RESERVED", "RELEASED", { reason: "test" });
    const h2 = await hold("E", 666_666n);
    await event("E", h2, "RESERVED", "RELEASED", { reason: "test" });
    // An adjustment of this month counts, negative ones too: −1/3 → spent 333 333 + 1/3.
    await entry("E", p2, -1n, 3n, { kind: "adjustment" });
    await expectDbError(hold("E", 666_667n), /budget_exceeded/);
    await entry("E", p2, -1n, 3n, { kind: "adjustment" }); // → 333 333 exactly
    const h3 = await hold("E", 666_667n);
    await event("E", h3, "RESERVED", "RELEASED", { reason: "test" });
    // A reconciled amount replaces the metered one of its operation: p3 is charged at its cap
    // (100) by an operator, then reconciled to 1/2 → spent 333 333 + 1/2.
    const p3 = await pending(100n);
    await pgx.admin.transaction(async (tx) => {
      const id = crypto.randomUUID();
      await tx.insert(costEntries).values({
        orgId: ten.E.org,
        operationId: p3,
        kind: "metered",
        amountNum: 100n,
        amountDen: 1n,
        currency: "USD",
        sourceRef: `operator:${id}`,
        occurredAt: new Date(),
      });
      await tx.insert(costEvents).values({
        id,
        orgId: ten.E.org,
        operationId: p3,
        fromStatus: "PENDING",
        toStatus: "METERED",
        occurredAt: new Date(),
        actorKind: "user",
        actorUserId: ten.E.user,
        reason: "operator_charged_at_cap",
        data: { note: "console shows a charge" },
      });
    });
    await expectDbError(hold("E", 666_568n), /budget_exceeded/); // 333 433 spent
    await entry("E", p3, 1n, 2n, { kind: "reconciled", level: "invoice" });
    await expectDbError(hold("E", 666_667n), /budget_exceeded/);
    await hold("E", 666_666n);
    // Tenant A's budget saw none of this.
    expect(
      await count(
        sql`select count(*) as c from cost_entries e join cost_reservations r
              on r.operation_id = e.operation_id where r.budget_id = ${ten.A.budget}`,
      ),
    ).toBe(0);
  });

  it("the month is the UTC month of the hold, whatever the session's time zone", async () => {
    // F: limit 1 000. Entries at the edges of this UTC month: only the two inside count (300).
    const now = new Date();
    const m0 = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const m1 = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    const p = await hold("F", 0n);
    await event("F", p, "RESERVED", "PENDING");
    await entry("F", p, 500n, 1n, { kind: "adjustment", occurredAt: new Date(m0 - 1) });
    await entry("F", p, 100n, 1n, { kind: "adjustment", occurredAt: new Date(m0) });
    await entry("F", p, 200n, 1n, { kind: "adjustment", occurredAt: new Date(m1 - 1) });
    await entry("F", p, 500n, 1n, { kind: "adjustment", occurredAt: new Date(m1) });
    const holdAt = (zone: string, cap: bigint) =>
      withOrg(app, ten.F.org, async (tx) => {
        await tx.execute(sql`select set_config('TimeZone', ${zone}, true)`);
        return holdIn(tx, "F", await actionIn(tx, "F"), cap);
      });
    for (const zone of ["America/Los_Angeles", "Pacific/Kiritimati", "UTC"])
      await expectDbError(holdAt(zone, 701n), /budget_exceeded/);
    const h = await holdAt("America/Los_Angeles", 700n);
    await event("F", h, "RESERVED", "RELEASED", { reason: "test" });
    await holdAt("Pacific/Kiritimati", 700n);
  });
});

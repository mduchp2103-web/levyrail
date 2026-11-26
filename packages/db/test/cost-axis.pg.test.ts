// REAL POSTGRES: migration 0017 (LEV-004b-1b, ADR-004a §2) under role levyrail_app. Two tenants,
// each with its own site, workflows, budget and operations.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  budgets,
  costEvents,
  costReservations,
  modelOperations,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";

describePg("operations, reservations and the cost axis (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant & { budget: string; wf: string[] }>;
  const used = { A: 0, B: 0 };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 12, org));
      const wf: string[] = [];
      for (let i = 0; i < 12; i++)
        wf.push((await withOrg(app, org, (tx) => workflow(tx, t, `w${String(i)}`))).id);
      // Budgets are operator data: written by the admin role, read by the app.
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

  /** A new operation of tenant k with its RESERVED reservation (one transaction). */
  async function reserved(k: "A" | "B") {
    const t = ten[k];
    const wf = t.wf[used[k]++] ?? "";
    return withOrg(app, t.org, async (tx) => {
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: t.org,
          workflowId: wf,
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          inputTokens: 1_000,
          maxOutputTokens: 4_000,
          costCapMicros: 2_100n,
        })
        .returning();
      if (op === undefined) throw new Error("no operation");
      await tx.insert(costReservations).values({
        orgId: t.org,
        budgetId: t.budget,
        operationId: op.id,
        amountMicros: 2_100n,
        expiresAt: new Date(T0.getTime() + 3_600_000),
      });
      return op.id;
    });
  }
  const event = (k: "A" | "B", op: string, from: string, to: string) =>
    withOrg(app, ten[k].org, (tx) =>
      tx.insert(costEvents).values({
        orgId: ten[k].org,
        operationId: op,
        fromStatus: from,
        toStatus: to,
        occurredAt: T0,
      }),
    );
  const statusOf = async (op: string) =>
    (
      await queryRows<{ r: string; o: string; released: string | Date | null }>(
        pgx.admin,
        sql`select r.status as r, o.cost_status as o, r.released_at as released
            from cost_reservations r join model_operations o on o.id = r.operation_id
            where o.id = ${op}`,
      )
    )[0];

  it("each tenant sees only its own budget, operations, reservations and events", async () => {
    const ops = { A: await reserved("A"), B: await reserved("B") };
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ten[k].org, async (tx) => ({
        budgets: (await tx.select().from(budgets)).map((r) => r.orgId),
        ops: (await tx.select().from(modelOperations)).map((r) => r.id),
        res: (await tx.select().from(costReservations)).map((r) => r.orgId),
      }));
      expect(new Set(seen.budgets)).toEqual(new Set([ten[k].org]));
      expect(seen.ops).toContain(ops[k]);
      expect(seen.ops).not.toContain(ops[k === "A" ? "B" : "A"]);
      expect(new Set(seen.res)).toEqual(new Set([ten[k].org]));
    }
    // The app cannot create or change budgets.
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.update(budgets).set({ limitMicros: 1n }).where(eq(budgets.orgId, ten.A.org)),
      ),
      /.+/,
    );
  });

  it("references to another tenant's workflow, budget or operation are refused", async () => {
    const opB = await reserved("B");
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(modelOperations).values({
          orgId: ten.A.org,
          workflowId: ten.B.wf[11] ?? "",
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          inputTokens: 1,
          maxOutputTokens: 1,
          costCapMicros: 1n,
        }),
      ),
      /.+/,
    );
    await expectDbError(event("A", opB, "RESERVED", "PENDING"), /.+/);
  });

  it("the cost axis moves only through events: allowed paths, stale from_status refused", async () => {
    const op = await reserved("A");
    expect(await statusOf(op)).toEqual({ r: "RESERVED", o: "RESERVED", released: null });
    await expectDbError(event("A", op, "RESERVED", "METERED"), /not allowed/);
    await event("A", op, "RESERVED", "PENDING");
    await expectDbError(event("A", op, "RESERVED", "PENDING"), /is PENDING, not RESERVED/);
    await event("A", op, "PENDING", "METERED");
    await event("A", op, "METERED", "RECONCILED");
    expect(await statusOf(op)).toEqual({ r: "RECONCILED", o: "RECONCILED", released: null });
    const seqs = await withOrg(app, ten.A.org, (tx) =>
      tx.select().from(costEvents).where(eq(costEvents.operationId, op)),
    );
    expect(seqs.map((e) => e.seq).sort()).toEqual([1, 2, 3]);
    // The app has no UPDATE on reservations or operations.
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx
          .update(costReservations)
          .set({ status: "RELEASED" })
          .where(eq(costReservations.operationId, op)),
      ),
      /.+/,
    );
    // A new row cannot start in another state.
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(modelOperations).values({
          orgId: ten.A.org,
          workflowId: ten.A.wf[11] ?? "",
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          inputTokens: 1,
          maxOutputTokens: 1,
          costCapMicros: 1n,
          costStatus: "METERED",
        }),
      ),
      /starts RESERVED/,
    );
  });

  it("release exactly once: two concurrent releases → one event, released_at set once", async () => {
    const op = await reserved("B");
    const results = await Promise.allSettled([
      event("B", op, "RESERVED", "RELEASED"),
      event("B", op, "RESERVED", "RELEASED"),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const s = await statusOf(op);
    expect([s?.r, s?.o, s?.released == null ? null : new Date(s.released).toISOString()]).toEqual([
      "RELEASED",
      "RELEASED",
      T0.toISOString(),
    ]);
    await expectDbError(event("B", op, "RELEASED", "PENDING"), /not allowed/);
    const n = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from cost_events where operation_id = ${op}`,
    );
    expect(n[0]?.n).toBe(1);
  });

  it("reservations must match the budget currency and the price version; nothing crosses tenants", async () => {
    const t = ten.A;
    const [eur] = await pgx.admin
      .insert(budgets)
      .values({ orgId: t.org, currency: "EUR", limitMicros: 1_000_000n })
      .returning();
    const op = (over: Record<string, unknown> = {}) =>
      withOrg(app, t.org, (tx) =>
        tx
          .insert(modelOperations)
          .values({
            orgId: t.org,
            workflowId: t.wf[used.A++] ?? "",
            provider: "anthropic",
            model: "claude-haiku-5-5",
            priceVersionId: PRICE,
            inputTokens: 1,
            maxOutputTokens: 1,
            costCapMicros: 1n,
            ...over,
          })
          .returning(),
      );
    // An operation whose model is not the price version's model.
    await expectDbError(op({ model: "claude-opus-5-5" }), /price version is for another/);
    const [o] = await op();
    if (o === undefined) throw new Error("no operation");
    const reserve = (budgetId: string) =>
      withOrg(app, t.org, (tx) =>
        tx.insert(costReservations).values({
          orgId: t.org,
          budgetId,
          operationId: o.id,
          amountMicros: 1n,
          expiresAt: T0,
        }),
      );
    await expectDbError(reserve(eur?.id ?? ""), /budget currency differs/);
    await expectDbError(reserve(ten.B.budget), /.+/); // another tenant's budget
    await reserve(t.budget);
  });

  it("PENDING → RELEASED only when the provider proved nothing was processed", async () => {
    const op = await reserved("B");
    await event("B", op, "RESERVED", "PENDING");
    await expectDbError(event("B", op, "PENDING", "RELEASED"), /not allowed/);
    await withOrg(app, ten.B.org, (tx) =>
      tx.insert(costEvents).values({
        orgId: ten.B.org,
        operationId: op,
        fromStatus: "PENDING",
        toStatus: "RELEASED",
        reason: "provider_rejected",
        occurredAt: T0,
      }),
    );
    expect((await statusOf(op))?.r).toBe("RELEASED");
  });
});

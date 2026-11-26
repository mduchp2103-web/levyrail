// REAL POSTGRES: migration 0020 (LEV-004b-1c, ADR-004a §2) under role levyrail_app. Two tenants,
// each with its own site, workflows, budget and operations. Cost events are written by the owner
// role here (the app has no INSERT on cost_events; its write path comes with LEV-004b-2).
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
import { type Tenant, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
const HOUR = 3_600_000;
type K = "A" | "B";

describePg("the cost axis (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string; wf: string[] }>;
  const used = { A: 0, B: 0 };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 32, org));
      const wf: string[] = [];
      for (let i = 0; i < 32; i++)
        wf.push((await withOrg(app, org, (tx) => workflow(tx, t, `w${String(i)}`))).id);
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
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
    maxInputTokens: 1_000_000,
    maxOutputTokens: 4_000,
    costCapMicros: 510_000n,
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
        amountMicros: 510_000n,
        expiresAt: new Date(Date.now() + HOUR),
        ...res,
      });
      return op.id;
    });
  }
  /** A cost event as the owner role writes it (the guarded functions of b-2 will). */
  const event = (
    k: K,
    op: string,
    from: string,
    to: string,
    over: { reason?: string; data?: Record<string, unknown>; occurredAt?: Date } = {},
  ) =>
    pgx.admin.insert(costEvents).values({
      orgId: ten[k].org,
      operationId: op,
      fromStatus: from,
      toStatus: to,
      occurredAt: new Date(),
      ...over,
    });
  const statusOf = async (op: string) =>
    (
      await queryRows<{ r: string; o: string; released: boolean; after: boolean }>(
        pgx.admin,
        sql`select r.status as r, o.cost_status as o, r.released_at is not null as released,
                   coalesce(r.released_at > now() - interval '1 minute', false) as after
            from cost_reservations r join model_operations o on o.id = r.operation_id
            where o.id = ${op}`,
      )
    )[0];

  it("each tenant reads only its own operations, reservations and cost events", async () => {
    const ops = { A: await reserved("A"), B: await reserved("B") };
    for (const k of ["A", "B"] as const) await event(k, ops[k], "RESERVED", "PENDING");
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ten[k].org, async (tx) => ({
        ops: (await tx.select().from(modelOperations)).map((r) => r.orgId),
        res: (await tx.select().from(costReservations)).map((r) => r.orgId),
        ev: (await tx.select().from(costEvents)).map((r) => r.orgId),
      }));
      for (const list of [seen.ops, seen.res, seen.ev])
        expect(new Set(list)).toEqual(new Set([ten[k].org]));
    }
  });

  it("the app cannot write cost events or change rows; the owner cannot bypass the axis either", async () => {
    const op = await reserved("A");
    const asApp = (q: ReturnType<typeof sql>) => withOrg(app, ten.A.org, (tx) => tx.execute(q));
    for (const q of [
      sql`insert into cost_events (id, org_id, operation_id, from_status, to_status, occurred_at)
          values (gen_random_uuid(), ${ten.A.org}, ${op}, 'RESERVED', 'PENDING', now())`,
      sql`update cost_reservations set status = 'RELEASED' where operation_id = ${op}`,
      sql`update model_operations set cost_status = 'METERED' where id = ${op}`,
      sql`delete from cost_reservations where operation_id = ${op}`,
      sql`delete from cost_events`,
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

  it("an event on another tenant's operation looks like one on an unknown operation", async () => {
    const opB = await reserved("B");
    await expectDbError(
      event("A", opB, "RESERVED", "PENDING"),
      /no reservation for this operation/,
    );
    await expectDbError(
      event("A", "01900000-0000-7000-8000-000000000000", "RESERVED", "PENDING"),
      /no reservation for this operation/,
    );
    expect((await statusOf(opB))?.r).toBe("RESERVED");
  });

  it("allowed paths; no metering without evidence; stale from_status refused; released_at comes from the database clock", async () => {
    const op = await reserved("A");
    await expectDbError(event("A", op, "RESERVED", "METERED"), /not allowed/);
    await event("A", op, "RESERVED", "PENDING");
    await expectDbError(event("A", op, "RESERVED", "PENDING"), /is PENDING, not RESERVED/);
    // No metering or reconciliation without evidence (LEV-004b-3 adds both with their tables).
    for (const [from, to] of [
      ["PENDING", "METERED"],
      ["PENDING", "RECONCILED"],
    ] as const)
      await expectDbError(event("A", op, from, to), /not allowed/);
    expect(await statusOf(op)).toEqual({
      r: "PENDING",
      o: "PENDING",
      released: false,
      after: false,
    });
    const seqs = await pgx.admin.select().from(costEvents).where(eq(costEvents.operationId, op));
    expect(seqs.map((e) => e.seq)).toEqual([1]);
    // occurred_at is the caller's account (1990 here); released_at still comes from the database
    // clock (recent), never from the caller.
    const op2 = await reserved("A");
    await expectDbError(event("A", op2, "RESERVED", "RELEASED"), /not allowed/); // no reason
    await event("A", op2, "RESERVED", "RELEASED", {
      reason: "approval_rejected",
      occurredAt: new Date("1990-01-01T00:00:00Z"),
    });
    expect(await statusOf(op2)).toEqual({
      r: "RELEASED",
      o: "RELEASED",
      released: true,
      after: true,
    });
  });

  it("an expired reservation or a blocked budget cannot start a call", async () => {
    // The database stamps created_at and requires a future expiry (0018): let a short hold lapse
    // on the database clock (a fake clock cannot move now()).
    const expired = await reserved("B", { expiresAt: new Date(Date.now() + 1_000) });
    await new Promise((r) => setTimeout(r, 1_200));
    await expectDbError(event("B", expired, "RESERVED", "PENDING"), /not allowed/);
    const live = await reserved("B");
    await pgx.admin
      .update(budgets)
      .set({ blockedAt: new Date(), blockedReason: "overage" })
      .where(eq(budgets.id, ten.B.budget));
    try {
      await expectDbError(event("B", live, "RESERVED", "PENDING"), /not allowed/);
    } finally {
      await pgx.admin
        .update(budgets)
        .set({ blockedAt: null, blockedReason: null })
        .where(eq(budgets.id, ten.B.budget));
    }
    await event("B", live, "RESERVED", "PENDING");
  });

  it("PENDING → RELEASED only with a recorded pre-processing rejection", async () => {
    const op = await reserved("B");
    await event("B", op, "RESERVED", "PENDING");
    for (const over of [
      {},
      { reason: "provider_rejected" },
      { reason: "provider_rejected", data: { http_status: 529, error_class: "overloaded" } },
      { reason: "provider_rejected", data: { http_status: 400 } },
      { reason: "timeout", data: { http_status: 400, error_class: "invalid_request" } },
    ])
      await expectDbError(event("B", op, "PENDING", "RELEASED", over), /not allowed/);
    await event("B", op, "PENDING", "RELEASED", {
      reason: "provider_rejected",
      data: { http_status: 400, error_class: "invalid_request" },
    });
    expect((await statusOf(op))?.r).toBe("RELEASED");
  });

  it("release exactly once: four concurrent releases → one event, released once", async () => {
    const op = await reserved("B");
    const results = await Promise.allSettled(
      [1, 2, 3, 4].map(() => event("B", op, "RESERVED", "RELEASED", { reason: "cancelled" })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await statusOf(op))?.released).toBe(true);
    await expectDbError(event("B", op, "RELEASED", "PENDING"), /not allowed/);
    const n = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from cost_events where operation_id = ${op}`,
    );
    expect(n[0]?.n).toBe(1);
  });

  it("expiry is checked on the wall clock: a transaction begun before expiry cannot start the call after it", async () => {
    const op = await reserved("A", { expiresAt: new Date(Date.now() + 1_000) });
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select now()`); // the transaction's now() is fixed here
        await new Promise((r) => setTimeout(r, 1_300));
        await tx.insert(costEvents).values({
          orgId: ten.A.org,
          operationId: op,
          fromStatus: "RESERVED",
          toStatus: "PENDING",
          occurredAt: new Date(),
        });
      }),
      /not allowed/,
    );
    expect((await statusOf(op))?.r).toBe("RESERVED");
  });

  it("the owner cannot move a status without an event, even with the apply flag set", async () => {
    const op = await reserved("A");
    for (const q of [
      sql`update cost_reservations set status = 'PENDING' where operation_id = ${op}`,
      sql`update model_operations set cost_status = 'PENDING' where id = ${op}`,
    ])
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`select set_config('levyrail.cost_apply', 'on', true)`);
          await tx.execute(q);
        }),
        /changes only through cost_events/,
      );
    expect(await statusOf(op)).toMatchObject({ r: "RESERVED", o: "RESERVED" });
  });

  it("recorded_at comes from the database; a blank reason is no reason", async () => {
    const op = await reserved("A");
    await expectDbError(event("A", op, "RESERVED", "RELEASED", { reason: "  " }), /not allowed/);
    await pgx.admin.insert(costEvents).values({
      orgId: ten.A.org,
      operationId: op,
      fromStatus: "RESERVED",
      toStatus: "RELEASED",
      reason: "cancelled",
      occurredAt: new Date(),
      recordedAt: new Date("1990-01-01T00:00:00Z"),
    });
    const [row] = await queryRows<{ fresh: boolean }>(
      pgx.admin,
      sql`select recorded_at > now() - interval '1 minute' as fresh
          from cost_events where operation_id = ${op}`,
    );
    expect(row?.fresh).toBe(true);
  });

  it("release then reserve in one transaction, twice concurrently on one budget: no deadlock", async () => {
    const ops = [await reserved("B"), await reserved("B")];
    const results = await Promise.allSettled(
      ops.map((op) =>
        // One transaction (as the b-2 functions will run): event first, then a new reserve.
        pgx.admin.transaction(async (tx) => {
          await tx.insert(costEvents).values({
            orgId: ten.B.org,
            operationId: op,
            fromStatus: "RESERVED",
            toStatus: "RELEASED",
            reason: "cancelled",
            occurredAt: new Date(),
          });
          await tx.execute(sql`select pg_sleep(0.2)`);
          const [o] = await tx.insert(modelOperations).values(opValues("B")).returning();
          await tx.insert(costReservations).values({
            orgId: ten.B.org,
            budgetId: ten.B.budget,
            operationId: o?.id ?? "",
            amountMicros: 510_000n,
            expiresAt: new Date(Date.now() + HOUR),
          });
        }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  });
});

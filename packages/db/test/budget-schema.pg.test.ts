// REAL POSTGRES: migration 0016 (LEV-004b-1, ADR-004a) under role levyrail_app. Two tenants, each
// with its own site, workflow, budget and operation.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  budgets,
  costEntries,
  costEvents,
  costReservations,
  modelOperations,
  priceTiers,
  usageRecords,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";

describePg("budget and usage ledger schema (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant & { budget: string; wf: string[] }>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 8, org));
      const wf: string[] = [];
      for (let i = 0; i < 8; i++)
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
    const wf = t.wf[n++ % 8] ?? "";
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

  it("the seed price version has two tiers; the app can read but never change prices", async () => {
    const tiers = await withOrg(app, ten.A.org, (tx) =>
      tx.select().from(priceTiers).where(eq(priceTiers.priceVersionId, PRICE)),
    );
    expect(
      tiers
        .map((t) => [t.maxPromptTokens, t.inputMicrosPerMtok, t.outputMicrosPerMtok])
        .sort((a, b) => Number(a[0] ?? Infinity) - Number(b[0] ?? Infinity)),
    ).toEqual([
      [100_000, 100_000n, 500_000n],
      [null, 500_000n, 2_500_000n],
    ]);
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(sql`update price_tiers set input_micros_per_mtok = 0`),
      ),
      /.+/,
    );
    await expectDbError(
      pgx.admin.execute(sql`update price_tiers set input_micros_per_mtok = 0`),
      /append-only|append_only|not allowed/i,
    );
  });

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
    const opA = await reserved("A");
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(modelOperations).values({
          orgId: ten.A.org,
          workflowId: ten.B.wf[7] ?? "",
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
    const usage = (op: string) =>
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(usageRecords).values({
          orgId: ten.A.org,
          operationId: op,
          provider: "anthropic",
          providerRequestId: `req_${op}`,
          inputTokens: 1,
          outputTokens: 1,
        }),
      );
    await expectDbError(usage(opB), /.+/);
    await expectDbError(event("A", opB, "RESERVED", "PENDING"), /.+/);
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(costEntries).values({
          orgId: ten.A.org,
          budgetId: ten.B.budget,
          operationId: opA,
          kind: "metered",
          amountMicros: 1n,
          basis: "provider_usage",
          sourceRef: "u1",
          occurredAt: T0,
        }),
      ),
      /.+/,
    );
    await usage(opA); // its own operation is fine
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
          workflowId: ten.A.wf[7] ?? "",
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

  it("logs are append-only; usage once per provider request id; entries idempotent", async () => {
    const op = await reserved("A");
    const usage = () =>
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(usageRecords).values({
          orgId: ten.A.org,
          operationId: op,
          provider: "anthropic",
          providerRequestId: "req_same",
          inputTokens: 10,
          outputTokens: 20,
        }),
      );
    await usage();
    await expectDbError(usage(), /usage_records_provider_request_key/);
    const entry = (over: Record<string, unknown> = {}) =>
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(costEntries).values({
          orgId: ten.A.org,
          budgetId: ten.A.budget,
          operationId: op,
          kind: "metered",
          amountMicros: 11n,
          priceVersionId: PRICE,
          basis: "provider_usage",
          sourceRef: "req_same",
          occurredAt: T0,
          ...over,
        }),
      );
    await entry();
    await expectDbError(entry(), /cost_entries_operation_kind_source_key/);
    // reconciled only from a billing source, with its level
    await expectDbError(entry({ kind: "reconciled", sourceRef: "bill-1" }), /basis_by_kind/);
    await entry({
      kind: "reconciled",
      basis: "provider_billing",
      level: "day",
      sourceRef: "bill-1",
    });
    for (const table of ["cost_events", "usage_records", "cost_entries"])
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.execute(sql`delete from ${sql.raw(table)}`)),
        /.+/,
      );
  });
});

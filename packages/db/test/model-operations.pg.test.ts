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
type K = "A" | "B" | "C" | "D";

describePg("model operations and reservations (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string; wf: string[] }>;
  const used = { A: 0, B: 0, C: 0, D: 0 };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    // A and B: shape and isolation; C and D (USD 5 each): the reserve step.
    for (const k of ["A", "B", "C", "D"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 32, org));
      const wf: string[] = [];
      for (let i = 0; i < 32; i++)
        wf.push((await withOrg(app, org, (tx) => workflow(tx, t, `w${String(i)}`))).id);
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: k < "C" ? 10_000_000n : 5_000_000n })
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

  /** An operation of tenant k with the given cap and its reservation, in one app transaction. */
  const capped = (k: K, cap: bigint, expiresAt = new Date(Date.now() + HOUR)) =>
    withOrg(app, ten[k].org, async (tx) => {
      const [op] = await tx
        .insert(modelOperations)
        .values(opValues(k, { costCapMicros: cap }))
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: ten[k].budget,
        operationId: op?.id ?? "",
        amountMicros: cap,
        expiresAt,
      });
      return op?.id ?? "";
    });

  it("reserve: two concurrent reservations at the limit → at most one; the other tenant is unaffected", async () => {
    const both = await Promise.allSettled([capped("C", 3_000_000n), capped("C", 3_000_000n)]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = both.find((r) => r.status === "rejected");
    await expectDbError(Promise.reject(lost?.reason as Error), /budget_exceeded/);
    await capped("D", 3_000_000n);
    await expectDbError(capped("C", 2_000_001n), /budget_exceeded/);
    await capped("C", 2_000_000n); // exactly at the limit
  });

  it("reserve: an expired hold is not counted; a live one is", async () => {
    // D already holds 3 000 000 of 5 000 000 (previous test). This hold expires in 1.5 s.
    await capped("D", 2_000_000n, new Date(Date.now() + 1_500));
    await expectDbError(capped("D", 2_000_000n), /budget_exceeded/);
    await new Promise((r) => setTimeout(r, 1_600)); // the database clock, not a fake one
    await capped("D", 2_000_000n);
    await expectDbError(capped("D", 1n << 0n), /budget_exceeded|below the price/);
  });

  it("reserve: a blocked budget refuses every new reservation", async () => {
    await pgx.admin.execute(
      sql`update budgets set blocked_at = now(), blocked_reason = 'overage' where id = ${ten.A.budget}`,
    );
    try {
      await expectDbError(reserved("A"), /budget_blocked/);
    } finally {
      await pgx.admin.execute(
        sql`update budgets set blocked_at = null, blocked_reason = null where id = ${ten.A.budget}`,
      );
    }
  });

  it("times come from the database: created_at is stamped, expires_at must be in the future", async () => {
    await expectDbError(
      reserved("A", {
        createdAt: new Date("1970-01-01T00:00:00Z"),
        expiresAt: new Date("1970-01-02T00:00:00Z"),
      }),
      /expires in the future/,
    );
    const op = await reserved("A", { createdAt: new Date("1970-01-01T00:00:00Z") });
    const [row] = await queryRows<{ fresh: boolean }>(
      pgx.admin,
      sql`select bool_and(r.created_at > now() - interval '1 minute'
                      and o.created_at > now() - interval '1 minute') as fresh
          from cost_reservations r join model_operations o on o.id = r.operation_id
          where o.id = ${op}`,
    );
    expect(row?.fresh).toBe(true);
  });

  it("the cap covers the token limits at the current price version; money stays integral", async () => {
    const op = (over: Record<string, unknown>) =>
      withOrg(app, ten.A.org, (tx) => tx.insert(modelOperations).values(opValues("A", over)));
    await expectDbError(op({ costCapMicros: 5n, maxOutputTokens: 1 }), /below the price/);
    await expectDbError(op({ costCapMicros: 2_099n }), /below the price/); // 1000×0.1 + 4000×0.5
    await expectDbError(op({ maxInputTokens: 0 }), /model_operations_sizes/);
    for (const bad of ["'NaN'", "1.5", "-1", "'Infinity'"])
      await expectDbError(
        pgx.admin.execute(
          sql`insert into model_operations (id, org_id, workflow_id, provider, model,
                price_version_id, max_input_tokens, max_output_tokens, cost_cap_micros)
              values (gen_random_uuid(), ${ten.A.org}, ${ten.A.wf[31] ?? ""}, 'anthropic',
                'claude-haiku-5-5', ${PRICE}, 1000, 4000, ${sql.raw(bad)}::numeric)`,
        ),
        /check constraint|below the price/,
      );
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`insert into price_versions (id, provider, model, currency, effective_from,
          source_url, checked_at, checked_by)
        values ('anthropic/claude-haiku-5-5/2099-01-01', 'anthropic', 'claude-haiku-5-5', 'USD',
          '2099-01-01T00:00:00Z', 'https://example.com/p', now(), 'test')`);
      await tx.execute(sql`insert into price_tiers (id, price_version_id, max_prompt_tokens,
          input_micros_per_mtok, output_micros_per_mtok)
        values (gen_random_uuid(), 'anthropic/claude-haiku-5-5/2099-01-01', null, 1, 1)`);
    });
    await expectDbError(
      op({ priceVersionId: "anthropic/claude-haiku-5-5/2099-01-01" }),
      /not the current one/,
    );
  });

  it("rows start clean, other orgs are refused by RLS, and nothing can be truncated", async () => {
    await expectDbError(reserved("A", { status: "RELEASED" }), /starts RESERVED/);
    await expectDbError(reserved("A", { releasedAt: new Date() }), /starts RESERVED|released/);
    for (const over of [{ overEstimate: true }, { providerRequestId: "req_x" }])
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.insert(modelOperations).values(opValues("A", over))),
        /starts RESERVED/,
      );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(modelOperations).values({ ...opValues("B"), orgId: ten.B.org }),
      ),
      /row-level security|cross-tenant/,
    );
    const op = await reserved("A");
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(sql`delete from model_operations where id = ${op}`),
      ),
      /permission denied/,
    );
    for (const t of ["cost_reservations", "model_operations"])
      await expectDbError(pgx.admin.execute(sql.raw(`truncate ${t} cascade`)), /./);
  });

  it("the owner cannot change a status directly, even with a well-formed apply flag", async () => {
    const op = await reserved("A");
    for (const [flag, q] of [
      [
        `${op}:RELEASED`,
        sql`update cost_reservations set status = 'RELEASED', released_at = now() where operation_id = ${op}`,
      ],
      [`${op}:PENDING`, sql`update model_operations set cost_status = 'PENDING' where id = ${op}`],
      ["on", sql`update cost_reservations set status = 'PENDING' where operation_id = ${op}`],
    ] as const)
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`select set_config('levyrail.cost_apply', ${flag}, true)`);
          await tx.execute(q);
        }),
        /changes only through cost_events/,
      );
    expect((await statusOf(op))?.r).toBe("RESERVED");
  });
});

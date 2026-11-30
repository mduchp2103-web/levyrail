// REAL POSTGRES: migration 0019 (LEV-004b-1b2, spec §3, ADR-004a §2, §4) under role levyrail_app.
// Tenants A and B (USD 100 each): shape and isolation. C and D (USD 5 each): the reserve step.
// Every tenant has its own site and workflows.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, budgets, costReservations, modelOperations, withOrg } from "../src/index.js";
import { type Tenant, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
const HOUR = 3_600_000;
const HOLD = 510_000n; // ADR-004a §6
type K = "A" | "B" | "C" | "D";

describePg("reservations and the reserve step (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string; wf: string[] }>;
  const used = { A: 0, B: 0, C: 0, D: 0 };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B", "C", "D"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 24, org));
      const wf: string[] = [];
      for (let i = 0; i < 24; i++)
        wf.push((await withOrg(app, org, (tx) => workflow(tx, t, `w${String(i)}`))).id);
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: k < "C" ? 100_000_000n : 5_000_000n })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "", wf };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const opValues = (k: K, cap = HOLD) => ({
    orgId: ten[k].org,
    workflowId: ten[k].wf[used[k]++] ?? "",
    provider: "anthropic",
    model: "claude-haiku-5-5",
    priceVersionId: PRICE,
    maxInputTokens: 1_000_000,
    maxOutputTokens: 4_000,
    costCapMicros: cap,
  });
  /** Operation + reservation of tenant k in one transaction of tx (default: the app). */
  const reserveIn = async (
    tx: Db,
    k: K,
    cap = HOLD,
    res: Record<string, unknown> = {},
  ): Promise<string> => {
    const [op] = await tx.insert(modelOperations).values(opValues(k, cap)).returning();
    await tx.insert(costReservations).values({
      orgId: ten[k].org,
      budgetId: ten[k].budget,
      operationId: op?.id ?? "",
      amountMicros: cap,
      expiresAt: new Date(Date.now() + HOUR),
      ...res,
    });
    return op?.id ?? "";
  };
  const reserved = (k: K, cap = HOLD, res: Record<string, unknown> = {}) =>
    withOrg(app, ten[k].org, (tx) => reserveIn(tx, k, cap, res));
  const statusOf = async (op: string) =>
    (
      await queryRows<{ r: string }>(
        pgx.admin,
        sql`select status as r from cost_reservations where operation_id = ${op}`,
      )
    )[0]?.r;

  it("each tenant reads only its own reservations; the app cannot change or delete them", async () => {
    await reserved("A");
    const opB = await reserved("B");
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ten[k].org, (tx) => tx.select().from(costReservations));
      expect(new Set(seen.map((r) => r.orgId))).toEqual(new Set([ten[k].org]));
    }
    for (const q of [
      sql`update cost_reservations set status = 'RELEASED' where operation_id = ${opB}`,
      sql`delete from cost_reservations where operation_id = ${opB}`,
      sql`delete from model_operations where id = ${opB}`,
    ])
      await expectDbError(
        withOrg(app, ten.B.org, (tx) => tx.execute(q)),
        /permission denied/,
      );
    expect(await statusOf(opB)).toBe("RESERVED");
  });

  it("references to another tenant's budget or operation are refused", async () => {
    const opB = await reserved("B");
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(costReservations).values({
          orgId: ten.A.org,
          budgetId: ten.A.budget,
          operationId: opB,
          amountMicros: HOLD,
          expiresAt: new Date(Date.now() + HOUR),
        }),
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
          amountMicros: HOLD,
          expiresAt: new Date(Date.now() + HOUR),
        });
      }),
      /cross-tenant reference/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(costReservations).values({
          orgId: ten.B.org,
          budgetId: ten.B.budget,
          operationId: opB,
          amountMicros: HOLD,
          expiresAt: new Date(Date.now() + HOUR),
        }),
      ),
      /row-level security|cross-tenant/,
    );
  });

  it("a reservation holds exactly the cap, in the price currency; an operation always has one", async () => {
    for (const amount of [0n, 1n, HOLD + 1n])
      await expectDbError(
        reserved("A", HOLD, { amountMicros: amount }),
        /exactly the operation's cap/,
      );
    const [eur] = await pgx.admin
      .insert(budgets)
      .values({ orgId: ten.A.org, currency: "EUR", limitMicros: 100_000_000n })
      .returning();
    await expectDbError(reserved("A", HOLD, { budgetId: eur?.id }), /budget currency differs/);
    await expectDbError(
      withOrg(app, ten.A.org, (tx) => tx.insert(modelOperations).values(opValues("A"))),
      /has no reservation/,
    );
    await expectDbError(reserved("A", HOLD, { status: "RELEASED" }), /starts RESERVED/);
    await expectDbError(
      reserved("A", HOLD, { releasedAt: new Date() }),
      /starts RESERVED|released/,
    );
  });

  it("times come from the database: created_at is stamped, expires_at must be in the future", async () => {
    await expectDbError(
      reserved("A", HOLD, {
        createdAt: new Date("1970-01-01T00:00:00Z"),
        expiresAt: new Date("1970-01-02T00:00:00Z"),
      }),
      /expires in the future/,
    );
    const op = await reserved("A", HOLD, { createdAt: new Date("1970-01-01T00:00:00Z") });
    const [row] = await queryRows<{ fresh: boolean }>(
      pgx.admin,
      sql`select r.created_at > now() - interval '1 minute' as fresh
          from cost_reservations r where r.operation_id = ${op}`,
    );
    expect(row?.fresh).toBe(true);
  });

  it("reserve: two concurrent reservations at the limit → at most one; the other tenant is unaffected", async () => {
    const both = await Promise.allSettled([reserved("C", 3_000_000n), reserved("C", 3_000_000n)]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = both.find((r) => r.status === "rejected");
    await expectDbError(Promise.reject(lost?.reason as Error), /budget_exceeded/);
    await reserved("D", 3_000_000n);
    await expectDbError(reserved("C", 2_000_001n), /budget_exceeded/);
    await reserved("C", 2_000_000n); // exactly at the limit
  });

  for (const level of ["repeatable read", "serializable"] as const)
    it(`reserve under ${level}: a snapshot taken before the lock never over-books`, async () => {
      const run = (delayMs: number) =>
        app.transaction(
          async (tx) => {
            await tx.execute(sql`select set_config('app.org_id', ${ten.C.org}, true)`);
            // The snapshot is taken here, before the other transaction's hold commits.
            await tx.execute(sql`select count(*) from cost_reservations`);
            await new Promise((r) => setTimeout(r, delayMs));
            return reserveIn(tx, "C", HOLD);
          },
          { isolationLevel: level },
        );
      // C is full (5 000 000 held, test above): open exactly one free slot.
      await pgx.admin.execute(
        sql`update budgets set limit_micros = limit_micros + ${HOLD} where id = ${ten.C.budget}`,
      );
      const results = await Promise.allSettled([run(0), run(300)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const lost = results.find((r) => r.status === "rejected");
      await expectDbError(
        Promise.reject(lost?.reason as Error),
        /budget_exceeded|could not serialize/,
      );
    });

  it("reserve: an expired hold is not counted; a live one is", async () => {
    // D holds 3 000 000 of 5 000 000 (above). This hold expires in 1 s.
    await reserved("D", 2_000_000n, { expiresAt: new Date(Date.now() + 1_000) });
    await expectDbError(reserved("D", 2_000_000n), /budget_exceeded/);
    await new Promise((r) => setTimeout(r, 1_200)); // the database clock, not a fake one
    await reserved("D", 2_000_000n);
    await expectDbError(reserved("D", HOLD), /budget_exceeded/);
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
    await reserved("A");
  });

  it("the owner cannot change, delete or truncate a reservation, even with a well-formed flag", async () => {
    const op = await reserved("A");
    for (const [flag, q] of [
      [
        `${op}:RELEASED`,
        sql`update cost_reservations set status = 'RELEASED', released_at = now() where operation_id = ${op}`,
      ],
      ["on", sql`update cost_reservations set amount_micros = 0 where operation_id = ${op}`],
      ["", sql`delete from cost_reservations where operation_id = ${op}`],
    ] as const)
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`select set_config('levyrail.cost_apply', ${flag}, true)`);
          await tx.execute(q);
        }),
        /changes only through cost_events/,
      );
    await expectDbError(pgx.admin.execute(sql`truncate cost_reservations cascade`), /./);
    expect(await statusOf(op)).toBe("RESERVED");
  });

  it("another tenant's full budget leaks nothing: refused as RLS before any trigger reads it", async () => {
    // C's budget is full (tests above). A probes it with C's ids: whatever the amount, the answer
    // is the RLS error, never budget_exceeded or the cap, and C's budget row is not touched.
    const [c] = await queryRows<{ op: string; xmin: string }>(
      pgx.admin,
      sql`select r.operation_id as op, b.xmin::text as xmin
          from cost_reservations r join budgets b on b.id = r.budget_id
          where r.budget_id = ${ten.C.budget} limit 1`,
    );
    for (const amount of [HOLD, 1n])
      await expectDbError(
        withOrg(app, ten.A.org, (tx) =>
          tx.insert(costReservations).values({
            orgId: ten.C.org,
            budgetId: ten.C.budget,
            operationId: c?.op ?? "",
            amountMicros: amount,
            expiresAt: new Date(Date.now() + HOUR),
          }),
        ),
        /^(?![\s\S]*(budget_exceeded|operation's cap))[\s\S]*row-level security/,
      );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(modelOperations).values({ ...opValues("C"), orgId: ten.C.org }),
      ),
      /row-level security/,
    );
    const [after] = await queryRows<{ xmin: string }>(
      pgx.admin,
      sql`select xmin::text as xmin from budgets where id = ${ten.C.budget}`,
    );
    expect(after?.xmin).toBe(c?.xmin);
  });

  it("a hold that expires while waiting for the budget lock is refused; its operation rolls back", async () => {
    const count = async () =>
      (
        await queryRows<{ n: number }>(
          pgx.admin,
          sql`select count(*)::int as n from model_operations where org_id = ${ten.A.org}`,
        )
      )[0]?.n;
    const before = await count();
    let release: () => void = () => undefined;
    const holding = new Promise<void>((r) => {
      release = r;
    });
    const locker = pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select 1 from budgets where id = ${ten.A.budget} for update`);
      await holding;
    });
    await new Promise((r) => setTimeout(r, 100));
    const attempt = reserved("A", HOLD, { expiresAt: new Date(Date.now() + 500) });
    attempt.catch(() => undefined); // handled from the start; the assertion below still reads it
    await new Promise((r) => setTimeout(r, 900)); // the hold expires while the insert waits
    release();
    await locker;
    await expectDbError(attempt, /expires in the future/);
    expect(await count()).toBe(before);
  });
});

// REAL POSTGRES: migration 0033 (LEV-012 slice S4; ADR-004b §1–§2, ADR-007 §2.2, §2.6;
// docs/lev-012/spec.md §6.2). Tenants without a parent, each with its own agent and budget; every
// test that touches tenant data uses at least two of them.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  HOLD_ERRORS,
  actionAgents,
  actionEvents,
  actions,
  budgets,
  costEntries,
  costEvents,
  costReservations,
  modelOperations,
  releaseHold,
  reserveActionHold,
  startCall,
  withOrg,
} from "../src/index.js";
import { T0, hex } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;

describePg("the cost operation of a delegated action (0033, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  interface T {
    org: string;
    agent: string;
    budget: string;
  }
  /** A tenant with one agent and one budget. */
  const tenant = async (limitMicros: bigint, currency = "USD"): Promise<T> => {
    const org = await createOrg(pgx.admin, `T${String(++n)}`);
    const [agent] = await pgx.admin
      .insert(actionAgents)
      .values({ orgId: org, name: "agent" })
      .returning({ id: actionAgents.id });
    const [b] = await pgx.admin
      .insert(budgets)
      .values({ orgId: org, currency, limitMicros })
      .returning({ id: budgets.id });
    return { org, agent: agent?.id ?? "", budget: b?.id ?? "" };
  };
  let A: T;
  let B: T;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    A = await tenant(100_000_000n);
    B = await tenant(100_000_000n);
  });
  afterAll(async () => {
    await pgx.close();
  });

  const actionValues = (t: T, over: Record<string, unknown> = {}) => {
    const key = `g${String(++n)}`;
    return {
      orgId: t.org,
      type: "http.request",
      agentId: t.agent,
      idempotencyKey: key,
      fingerprint: hex(key),
      targetKind: "generic",
      executionMode: "delegated",
      snapshotSchema: "levyrail.action.v1",
      snapshotHash: hex(`snap:${key}`),
      expiresAt: new Date(T0.getTime() + HOUR),
      ...over,
    };
  };
  const newAction = async (tx: Db, t: T) => {
    const [a] = await tx.insert(actions).values(actionValues(t)).returning({ id: actions.id });
    if (a === undefined) throw new Error("no action");
    return a.id;
  };
  /** A delegated action of `t` with its hold, one transaction. Returns the operation id. */
  const held = (
    t: T,
    amountMicros: bigint,
    over: { currency?: string; budget?: string; expiresAt?: Date } = {},
    db: Db = app,
  ) =>
    withOrg(db, t.org, async (tx) => {
      const actionId = await newAction(tx, t);
      const r = await reserveActionHold(tx, {
        orgId: t.org,
        actionId,
        budgetId: over.budget ?? t.budget,
        amountMicros,
        currency: over.currency ?? "USD",
        expiresAt: over.expiresAt ?? new Date(Date.now() + HOUR),
      });
      return { ...r, actionId };
    });
  const status = async (op: string) =>
    (
      await queryRows<{ s: string; released: boolean }>(
        pgx.admin,
        sql`select status as s, released_at is not null as released from cost_reservations where operation_id = ${op}::uuid`,
      )
    )[0];
  const events = async (op: string) =>
    (await pgx.admin.select().from(costEvents).where(eq(costEvents.operationId, op)))
      .sort((x, y) => x.seq - y.seq)
      .map((e) => `${e.fromStatus}>${e.toStatus}`);
  const code = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
    } catch (e) {
      for (let x: unknown = e; x instanceof Error; x = x.cause) {
        const c = (x as { code?: unknown }).code;
        if (typeof c === "string") return c;
      }
      return "error";
    }
    return "ok";
  };
  const adjustment = (t: T, op: string, num: bigint, den: bigint, at = new Date()) =>
    pgx.admin.insert(costEntries).values({
      orgId: t.org,
      operationId: op,
      kind: "adjustment",
      amountNum: num,
      amountDen: den,
      currency: "USD",
      sourceRef: `test:${String(++n)}`,
      occurredAt: at,
    });

  it("an action operation names its action and currency and nothing of a model call", async () => {
    const h = await held(A, 250_000n);
    const [op] = await pgx.admin
      .select()
      .from(modelOperations)
      .where(eq(modelOperations.id, h.operationId));
    expect(op).toMatchObject({
      kind: "action",
      actionId: h.actionId,
      currency: "USD",
      costCapMicros: 250_000n,
      costStatus: "RESERVED",
      workflowId: null,
      provider: null,
      model: null,
      priceVersionId: null,
      maxInputTokens: null,
      maxOutputTokens: null,
    });
    expect((await status(h.operationId))?.s).toBe("RESERVED");
    // Every forbidden mix of kind and columns.
    const insert = (over: Record<string, unknown>) =>
      withOrg(app, A.org, async (tx) => {
        const actionId = await newAction(tx, A);
        await tx.insert(modelOperations).values({
          orgId: A.org,
          kind: "action",
          actionId,
          currency: "USD",
          costCapMicros: 1n,
          ...over,
        });
      });
    for (const over of [
      { currency: null },
      { currency: "usd" },
      { actionId: null },
      { provider: "anthropic" },
      { model: "m" },
      { maxInputTokens: 10 },
      { maxOutputTokens: 10 },
      { providerRequestId: "req_1" },
      { kind: "generate" },
    ])
      // Refused as a check violation, by the shape constraint or by the insert trigger before it.
      expect([over, await code(insert(over))]).toEqual([over, "23514"]);
    expect(await code(insert({ kind: "refund" }))).toBe("23514");
    await expectDbError(insert({ costCapMicros: -1n }), /model_operations_sizes/);
  });

  it("one operation per action; the action is delegated and of the same tenant; nothing changes afterwards", async () => {
    const h = await held(A, 1_000n);
    await expectDbError(
      withOrg(app, A.org, (tx) =>
        reserveActionHold(tx, {
          orgId: A.org,
          actionId: h.actionId,
          budgetId: A.budget,
          amountMicros: 1_000n,
          currency: "USD",
          expiresAt: new Date(Date.now() + HOUR),
        }),
      ),
      /model_operations_action_key/,
    );
    // B's action under A's operation, and A's operation on B's budget.
    const other = await held(B, 1_000n);
    await expectDbError(
      withOrg(app, A.org, (tx) =>
        tx.insert(modelOperations).values({
          orgId: A.org,
          kind: "action",
          actionId: other.actionId,
          currency: "USD",
          costCapMicros: 1n,
        }),
      ),
      /action_id/,
    );
    await expectDbError(held(A, 1_000n, { budget: B.budget }), /budget_id/);
    // A managed action has no action operation.
    await expectDbError(
      withOrg(app, A.org, async (tx) => {
        const [a] = await tx
          .insert(actions)
          .values(actionValues(A, { executionMode: "managed" }))
          .returning({ id: actions.id });
        await tx.insert(modelOperations).values({
          orgId: A.org,
          kind: "action",
          actionId: a?.id ?? "",
          currency: "USD",
          costCapMicros: 1n,
        });
      }),
      /belongs to a delegated action/,
    );
    for (const q of [
      sql`update model_operations set action_id = ${other.actionId}::uuid where id = ${h.operationId}::uuid`,
      sql`update model_operations set currency = 'EUR' where id = ${h.operationId}::uuid`,
      sql`update model_operations set cost_cap_micros = 0 where id = ${h.operationId}::uuid`,
    ]) {
      await expectDbError(
        withOrg(app, A.org, (tx) => tx.execute(q)),
        /permission denied|changes only through cost_events/,
      );
      await expectDbError(pgx.admin.execute(q), /changes only through cost_events/);
    }
  });

  it('an estimate of "0" is a real hold of zero; a budget of another currency is refused with no row left', async () => {
    const z = await tenant(0n);
    const h = await held(z, 0n);
    expect((await status(h.operationId))?.s).toBe("RESERVED");
    await expectDbError(held(z, 1n), /budget_exceeded/);
    const before = (await pgx.admin.select().from(modelOperations)).length;
    await expectDbError(held(A, 1_000n, { currency: "EUR" }), /budget currency differs/);
    const eur = await tenant(1_000n, "EUR");
    await expectDbError(held(eur, 10n, { currency: "USD" }), /budget currency differs/);
    expect((await pgx.admin.select().from(modelOperations)).length).toBe(before);
    expect((await status((await held(eur, 10n, { currency: "EUR" })).operationId))?.s).toBe(
      "RESERVED",
    );
  });

  it("budget at the limit: two concurrent holds that fit only once → one hold; the other tenant is untouched", async () => {
    for (const isolation of ["read committed", "repeatable read"] as const) {
      const t = await tenant(1_000n);
      const u = await tenant(1_000n);
      const attempt = () =>
        app
          .transaction(
            async (tx) => {
              await tx.execute(sql`select set_config('app.org_id', ${t.org}, true)`);
              const actionId = await newAction(tx, t);
              await reserveActionHold(tx, {
                orgId: t.org,
                actionId,
                budgetId: t.budget,
                amountMicros: 600n,
                currency: "USD",
                expiresAt: new Date(Date.now() + HOUR),
              });
            },
            { isolationLevel: isolation },
          )
          .then(
            () => "ok",
            (e: unknown) => {
              const out: string[] = [];
              for (let x: unknown = e; x instanceof Error; x = x.cause) out.push(x.message);
              return out.join(" <- ");
            },
          );
      const results = await Promise.all(Array.from({ length: 6 }, attempt));
      expect(results.filter((r) => r === "ok")).toHaveLength(1);
      for (const r of results.filter((x) => x !== "ok"))
        expect(r).toMatch(/budget_exceeded|could not serialize/);
      const rows = await pgx.admin
        .select()
        .from(costReservations)
        .where(eq(costReservations.budgetId, t.budget));
      expect(rows.map((r) => r.amountMicros)).toEqual([600n]);
      // The neighbour's budget of the same size still takes its own hold.
      expect((await status((await held(u, 600n)).operationId))?.s).toBe("RESERVED");
    }
  });

  it("spent is exact: thirds add up to one, an entry of another month does not count, a released hold counts nothing", async () => {
    const t = await tenant(10n);
    const u = await tenant(10n);
    const h = await held(t, 4n);
    expect(await withOrg(app, t.org, (tx) => releaseHold(tx, h.operationId, "cancelled"))).toBe(
      true,
    );
    // Released: the 4 held are free again.
    const full = await held(t, 10n);
    await withOrg(app, t.org, (tx) => releaseHold(tx, full.operationId, "cancelled"));
    // Three thirds are exactly 1: a hold of 9 fits exactly, a hold of 10 does not.
    for (let i = 0; i < 3; i++) await adjustment(t, h.operationId, 1n, 3n);
    await expectDbError(held(t, 10n), /budget_exceeded/);
    const nine = await held(t, 9n);
    await withOrg(app, t.org, (tx) => releaseHold(tx, nine.operationId, "cancelled"));
    // One millionth more and 9 no longer fits; 8 does.
    await adjustment(t, h.operationId, 1n, 1_000_000n);
    await expectDbError(held(t, 9n), /budget_exceeded/);
    const eight = await held(t, 8n);
    await withOrg(app, t.org, (tx) => releaseHold(tx, eight.operationId, "cancelled"));
    // An entry of the previous month does not count; a negative adjustment gives room back.
    await adjustment(t, h.operationId, 5n, 1n, new Date(Date.now() - 40 * 24 * HOUR));
    expect((await status((await held(t, 8n)).operationId))?.s).toBe("RESERVED");
    // Nothing of this touched the other tenant's budget.
    expect((await status((await held(u, 10n)).operationId))?.s).toBe("RESERVED");
  });

  it("start_call: once, on a live hold, of an unblocked budget, by its own tenant", async () => {
    const h = await held(A, 1_000n);
    await withOrg(app, A.org, (tx) => startCall(tx, h.operationId));
    expect((await status(h.operationId))?.s).toBe("PENDING");
    expect(await events(h.operationId)).toEqual(["RESERVED>PENDING"]);
    expect(await code(withOrg(app, A.org, (tx) => startCall(tx, h.operationId)))).toBe(
      HOLD_ERRORS.notReserved,
    );
    // Another tenant, an unknown id and no tenant at all.
    const mine = await held(A, 1_000n);
    expect(await code(withOrg(app, B.org, (tx) => startCall(tx, mine.operationId)))).toBe(
      HOLD_ERRORS.notFound,
    );
    expect(
      await code(
        withOrg(app, B.org, (tx) => startCall(tx, "0190f5d2-0000-7000-8000-00000000dead")),
      ),
    ).toBe(HOLD_ERRORS.notFound);
    expect(await code(startCall(app, mine.operationId))).toBe("42501");
    expect((await status(mine.operationId))?.s).toBe("RESERVED");
    // Expired on the wall clock, even when the transaction began before the expiry.
    const short = await held(A, 1_000n, { expiresAt: new Date(Date.now() + 400) });
    expect(
      await code(
        withOrg(app, A.org, async (tx) => {
          await tx.execute(sql`select pg_sleep(0.6)`);
          await startCall(tx, short.operationId);
        }),
      ),
    ).toBe(HOLD_ERRORS.expired);
    // A blocked budget.
    const t = await tenant(10_000n);
    const blocked = await held(t, 100n);
    await pgx.admin.execute(
      sql`update budgets set blocked_at = now(), blocked_reason = 'overage' where id = ${t.budget}::uuid`,
    );
    expect(await code(withOrg(app, t.org, (tx) => startCall(tx, blocked.operationId)))).toBe(
      HOLD_ERRORS.budgetBlocked,
    );
    expect(await events(blocked.operationId)).toEqual([]);
  });

  it("release_hold: one event for two concurrent releases; a PENDING hold is kept; a reason is required", async () => {
    const h = await held(A, 2_000n);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        withOrg(app, A.org, (tx) => releaseHold(tx, h.operationId, "cancelled")),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await events(h.operationId)).toEqual(["RESERVED>RELEASED"]);
    expect(await status(h.operationId)).toEqual({ s: "RELEASED", released: true });
    const p = await held(A, 2_000n);
    await withOrg(app, A.org, (tx) => startCall(tx, p.operationId));
    expect(
      await code(withOrg(app, A.org, (tx) => releaseHold(tx, p.operationId, "cancelled"))),
    ).toBe(HOLD_ERRORS.notReserved);
    expect((await status(p.operationId))?.s).toBe("PENDING");
    const r = await held(A, 2_000n);
    for (const reason of ["", "   ", "x".repeat(201)])
      expect(await code(withOrg(app, A.org, (tx) => releaseHold(tx, r.operationId, reason)))).toBe(
        "22023",
      );
    expect(
      await code(withOrg(app, B.org, (tx) => releaseHold(tx, r.operationId, "cancelled"))),
    ).toBe(HOLD_ERRORS.notFound);
    expect(await code(releaseHold(app, r.operationId, "cancelled"))).toBe("42501");
    expect((await status(r.operationId))?.s).toBe("RESERVED");
  });

  it("a delegated action that ends before execution must give its hold back in the same transaction", async () => {
    const end = (to: string, release: boolean) =>
      withOrg(app, A.org, async (tx) => {
        const actionId = await newAction(tx, A);
        const h = await reserveActionHold(tx, {
          orgId: A.org,
          actionId,
          budgetId: A.budget,
          amountMicros: 3_000n,
          currency: "USD",
          expiresAt: new Date(Date.now() + HOUR),
        });
        if (release) await releaseHold(tx, h.operationId, to.toLowerCase());
        await tx.insert(actionEvents).values({
          orgId: A.org,
          actionId,
          axis: "authorization",
          fromStatus: "PENDING",
          toStatus: to,
          actorKind: "system",
          source: "api",
          occurredAt: T0,
        });
        return h.operationId;
      });
    for (const to of ["REJECTED", "CANCELLED", "EXPIRED"]) {
      await expectDbError(end(to, false), /with its budget hold still reserved/);
      expect((await status(await end(to, true)))?.s).toBe("RELEASED");
    }
    // An action without a hold (a managed one, or a generic row of an older slice) is not concerned.
    const plain = await withOrg(app, A.org, async (tx) => {
      const id = await newAction(tx, A);
      await tx.insert(actionEvents).values({
        orgId: A.org,
        actionId: id,
        axis: "authorization",
        fromStatus: "PENDING",
        toStatus: "CANCELLED",
        actorKind: "system",
        source: "api",
        occurredAt: T0,
      });
      return id;
    });
    expect(plain).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("grants: the runtime role writes no cost event; the auth role and PUBLIC get neither function; temp tables change nothing", async () => {
    const h = await held(A, 1_000n);
    await expectDbError(
      withOrg(app, A.org, (tx) =>
        tx.insert(costEvents).values({
          orgId: A.org,
          operationId: h.operationId,
          fromStatus: "RESERVED",
          toStatus: "PENDING",
          occurredAt: new Date(),
        }),
      ),
      /permission denied/,
    );
    const grants = await queryRows<{ grantee: string; routine_name: string }>(
      pgx.admin,
      sql`select grantee, routine_name from information_schema.routine_privileges
          where routine_schema = 'public' and routine_name in ('start_call', 'release_hold', 'budget_spent', 'check_action_hold_released')
            and grantee in ('PUBLIC', 'levyrail_app', 'levyrail_auth') order by 1, 2`,
    );
    expect(grants).toEqual([
      { grantee: "levyrail_app", routine_name: "release_hold" },
      { grantee: "levyrail_app", routine_name: "start_call" },
    ]);
    // A new connection (plans are cached per session) with temporary look-alikes.
    const pgm = await import("pg");
    const { drizzle } = await import("drizzle-orm/node-postgres");
    const client = new pgm.default.Client(pgx.adminPool.options);
    await client.connect();
    try {
      await client.query("set role levyrail_app");
      const db: Db = drizzle(client);
      await db.execute(
        sql`create temp table cost_reservations (id uuid, org_id uuid, budget_id uuid, operation_id uuid, amount_micros numeric, status text, expires_at timestamptz, released_at timestamptz, created_at timestamptz)`,
      );
      await db.execute(
        sql`create temp table cost_events (id uuid, org_id uuid, operation_id uuid, from_status text, to_status text, actor_kind text, reason text, occurred_at timestamptz)`,
      );
      const theirs = await held(B, 500n);
      await db.execute(sql`
        insert into cost_reservations values (gen_random_uuid(), ${A.org}::uuid, ${B.budget}::uuid, ${theirs.operationId}::uuid, 500, 'RESERVED', now() + interval '1 hour', null, now())`);
      expect(await code(withOrg(db, A.org, (tx) => startCall(tx, theirs.operationId)))).toBe(
        HOLD_ERRORS.notFound,
      );
      expect(await code(withOrg(db, A.org, (tx) => releaseHold(tx, theirs.operationId, "x")))).toBe(
        HOLD_ERRORS.notFound,
      );
      await withOrg(db, A.org, (tx) => startCall(tx, h.operationId));
      expect(await queryRows(db, sql`select 1 from pg_temp.cost_events`)).toEqual([]);
      expect((await status(theirs.operationId))?.s).toBe("RESERVED");
    } finally {
      await client.end();
    }
    expect((await status(h.operationId))?.s).toBe("PENDING");
  });
});

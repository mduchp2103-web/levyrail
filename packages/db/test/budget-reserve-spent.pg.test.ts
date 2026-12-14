// REAL POSTGRES: migration 0113 (ADR-004c §6 step 2). The reserve step reads the month's spent
// from budget_spent_months (0112) instead of scanning the budget's reservations.
// - It counts the stored total: a row the owner sets away from the oracle moves the decision, for
//   that budget only (two orgs, two budgets).
// - REPEATABLE READ (C4's nit n1 on #1379, ADR-004a's reserve rule): an entry writer or a reserve
//   whose snapshot predates another entry's commit fails with 40001; it never counts a stale total
//   and the table never drifts from the oracle.
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { budgets, withOrg } from "../src/index.js";
import { T0, hex, tenant } from "./action-fixtures.js";
import { type SpentTenant, spentKit } from "./budget-spent-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, queryRows } from "./pg.js";
import { freshPostgres } from "./pg.js";

const LIMIT = 10_000n;
const HOUR = 3_600_000;
type K = "A" | "B" | "C" | "D" | "E" | "F";
const KS: K[] = ["A", "B", "C", "D", "E", "F"];

describePg("the reserve step reads the running total (0113, real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<K, SpentTenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of KS) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 1, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: LIMIT })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "" };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const { hold, pending } = spentKit(() => pgx, ten);
  const month = () => new Date().toISOString().slice(0, 7) + "-01";
  const drift = () =>
    queryRows<{ budget_id: string }>(pgx.admin, sql`select * from budget_month_spent_drift()`);
  const pids = new Map<pg.Client, number>();
  const client = async () => {
    const c = new pg.Client({ connectionString: pgx.adminPool.options.connectionString });
    c.on("error", () => undefined);
    await c.connect();
    const [r] = (await c.query("select pg_backend_pid() as pid")).rows as { pid: number }[];
    pids.set(c, r?.pid ?? 0);
    return c;
  };
  /** Until `c`'s backend waits on a lock. */
  const waitsOnLock = async (c: pg.Client) => {
    for (let i = 0; i < 500; i++) {
      const [w] = await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from pg_stat_activity
            where pid = ${pids.get(c) ?? 0} and wait_event_type = 'Lock'`,
      );
      if ((w?.n ?? 0) > 0) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("the transaction never waited on a lock");
  };
  /** A metered entry of `op` (micro-units), as the owner, in `c`'s open transaction. */
  const entrySql = (c: pg.Client, k: K, op: string, amount: bigint) =>
    c.query(
      `insert into cost_entries (id, org_id, operation_id, kind, amount_num, amount_den, currency,
         source_ref, occurred_at) values (gen_random_uuid(), $1, $2, 'metered', $3, 1, 'USD', $4, now())`,
      [ten[k].org, op, amount.toString(), `rr:${String(++n)}`],
    );

  it("counts the stored total of the month, for its own budget only", async () => {
    const op = await pending("A", 0n);
    const c = await client();
    try {
      await c.query("begin");
      await entrySql(c, "A", op, 4_000n);
      await c.query("commit");
    } finally {
      await c.end();
    }
    await hold("A", LIMIT - 4_000n);
    await expectDbError(hold("A", 1n), /budget_exceeded/);
    // The owner moves B's stored row away from the oracle (0): the reserve follows the row.
    await pgx.admin.execute(
      sql`insert into budget_spent_months (org_id, budget_id, month, spent_num, spent_den)
          values (${ten.B.org}::uuid, ${ten.B.budget}::uuid, ${month()}::date, ${LIMIT.toString()}::numeric, 1)`,
    );
    await expectDbError(hold("B", 1n), /budget_exceeded/);
    expect((await drift()).map((d) => d.budget_id)).toEqual([ten.B.budget]);
    await pgx.admin.execute(
      sql`delete from budget_spent_months where budget_id = ${ten.B.budget}::uuid`,
    );
    await hold("B", LIMIT);
    expect(await drift()).toEqual([]);
  });

  for (const existed of [true, false])
    it(`a REPEATABLE READ entry writer whose snapshot predates another entry's commit fails with 40001 (month row ${existed ? "already stored" : "created by the other"})`, async () => {
      const k: K = existed ? "C" : "D";
      const [op1, op2] = [await pending(k, 0n), await pending(k, 0n)];
      if (existed) {
        const c0 = await client();
        try {
          await c0.query("begin");
          await entrySql(c0, k, op1, 1n);
          await c0.query("commit");
        } finally {
          await c0.end();
        }
      }
      const [c1, c2] = [await client(), await client()];
      try {
        await c2.query("begin isolation level repeatable read");
        await c2.query("select 1"); // the snapshot
        await c1.query("begin");
        await entrySql(c1, k, op1, 100n);
        const waiting = entrySql(c2, k, op2, 200n).then(
          () => "written",
          (e: unknown) => (e as { code?: string }).code,
        );
        await waitsOnLock(c2); // c2 now waits on the budget row
        await c1.query("commit");
        expect(await waiting).toBe("40001");
        await c2.query("rollback");
      } finally {
        await c1.end();
        await c2.end();
      }
      expect(await drift()).toEqual([]);
    });

  for (const existed of [true, false])
    it(`a REPEATABLE READ reserve whose snapshot predates an entry's commit fails with 40001, never admits over the limit (month row ${existed ? "already stored" : "created by the entry"})`, async () => {
      const k: K = existed ? "E" : "F";
      const op = await pending(k, 0n);
      if (existed) await hold(k, 1n); // stores the month row at 0
      const [c1, c2] = [await client(), await client()];
      try {
        const [s] = await queryRows<{ v: string }>(
          pgx.admin,
          sql`select coalesce((select spent_num from budget_spent_months
              where budget_id = ${ten[k].budget}::uuid and month = ${month()}::date), 0)::text as v`,
        );
        const room = LIMIT - BigInt(s?.v ?? "0");
        await c2.query("begin isolation level repeatable read");
        await c2.query("set local role levyrail_app");
        await c2.query("select set_config('app.org_id', $1, true)", [ten[k].org]);
        const key = `rr-reserve-${String(++n)}`;
        const [a] = (
          await c2.query(
            `insert into actions (id, org_id, type, agent_id, idempotency_key, fingerprint, target_kind,
             execution_mode, snapshot_schema, snapshot_hash, expires_at)
           values (gen_random_uuid(), $1, 'http.request', $2, $3, $4, 'generic', 'delegated', 'levyrail.action.v1', $5, $6)
           returning id`,
            [
              ten[k].org,
              ten[k].agent,
              key,
              hex(key),
              hex(`snap:${key}`),
              new Date(T0.getTime() + HOUR),
            ],
          )
        ).rows as { id: string }[];
        // Another transaction spends the whole room and commits after c2's snapshot.
        await c1.query("begin");
        await entrySql(c1, k, op, room);
        await c1.query("commit");
        const reserved = (async () => {
          const [o] = (
            await c2.query(
              `insert into model_operations (id, org_id, kind, action_id, currency, cost_cap_micros)
             values (gen_random_uuid(), $1, 'action', $2, 'USD', 1) returning id`,
              [ten[k].org, a?.id],
            )
          ).rows as { id: string }[];
          await c2.query(
            `insert into cost_reservations (id, org_id, budget_id, operation_id, amount_micros, expires_at)
           values (gen_random_uuid(), $1, $2, $3, 1, $4)`,
            [ten[k].org, ten[k].budget, o?.id, new Date(Date.now() + HOUR)],
          );
          await c2.query("commit");
          return "reserved";
        })().catch((e: unknown) => (e as { code?: string; message?: string }).code ?? "?");
        expect(await reserved).toBe("40001");
        await c2.query("rollback").catch(() => undefined);
      } finally {
        await c1.end();
        await c2.end();
      }
      expect(await drift()).toEqual([]);
    });
});

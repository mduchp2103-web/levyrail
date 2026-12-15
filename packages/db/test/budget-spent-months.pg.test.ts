// REAL POSTGRES: migration 0112 (ADR-004c, issue #745 item 4). The spent of a budget's UTC month is
// a running total kept by cost_entries_month_spent; budget_month_spent_raw (the old scan) is the
// oracle and budget_month_spent_drift() must stay empty. Tenants A and B (two orgs, two budgets,
// a site each) for the property test and isolation; C (limit 1 000) for the floor.
// The property test (1) inserts entries as the owner, as budget-read.pg.test.ts does: the real
// paths stamp now() and amounts in micro-units, so they reach neither a previous month nor any
// fraction, and no runtime path writes adjustments or several rows in one statement. Tests 1b and 7
// write through the real paths (record_reported_usage, record_reconciliation).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actions,
  budgets,
  costEntries,
  costReservations,
  modelOperations,
  recordUsage,
  startCall,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, hex, tenant, workflow } from "./action-fixtures.js";
import { spentKit } from "./budget-spent-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const MIGRATION = join(import.meta.dirname, "../drizzle/0112_budget_spent_months.sql");
const BEFORE = join(import.meta.dirname, "../drizzle/0096_ops_budget_pressure.sql");
const HOUR = 3_600_000;
const LIMITS = { A: 10n ** 12n, B: 10n ** 12n, C: 1_000n, D: 10n ** 12n, E: 10n ** 12n } as const;
const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
const GEN_CAP = 510_000n; // the cap of 1,000,000 input and 4,000 output tokens
type K = keyof typeof LIMITS;
const KS = Object.keys(LIMITS) as K[];

/** The first day of the UTC month `back` months before now, and an instant inside it. */
const monthOf = (back: number) => {
  const now = new Date();
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
  return { day: first.toISOString().slice(0, 10), at: new Date(first.getTime() + 36 * HOUR) };
};

/** A small seeded generator, so a failing sequence can be replayed. */
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4_294_967_296;
};

describePg("the running total of a budget's month (0112, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string }>;
  const wf = {} as Record<K, string[]>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of KS) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, k === "D" || k === "E" ? 2 : 1, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: LIMITS[k] })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "" };
      wf[k] = [];
      if (k === "D" || k === "E")
        for (let i = 0; i < 2; i++)
          wf[k].push((await withOrg(app, org, (tx) => workflow(tx, t, `w${String(i)}`))).id);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const { hold, pending, entry, meter } = spentKit(() => pgx, ten);
  const drift = () =>
    queryRows<{ budget_id: string }>(pgx.admin, sql`select * from budget_month_spent_drift()`);
  const stored = async (k: K, day: string) =>
    (
      await queryRows<{ v: string }>(
        pgx.admin,
        sql`select spent_num::text || '/' || spent_den::text as v from budget_spent_months
            where budget_id = ${ten[k].budget}::uuid and month = ${day}::date`,
      )
    )[0]?.v;
  const raw = async (k: K, day: string) =>
    (
      await queryRows<{ v: string }>(
        pgx.admin,
        sql`select num::text || '/' || den::text as v
            from budget_month_spent_raw(${ten[k].budget}::uuid, ${day}::date)`,
      )
    )[0]?.v;

  it("test 1: random sequences of entries in two months and two orgs keep the total equal to the oracle after every write", async () => {
    const rnd = prng(745);
    const months = [monthOf(0), monthOf(1)];
    // budget_month_spent as it was before 0112 (0096), under another name, to compare with.
    const was = readFileSync(BEFORE, "utf8")
      .split("--> statement-breakpoint")
      .find((c) => c.includes("CREATE FUNCTION budget_month_spent("));
    if (was === undefined) throw new Error("budget_month_spent not in 0096");
    await pgx.admin.execute(
      sql.raw(
        was.replace(
          "CREATE FUNCTION budget_month_spent(",
          "CREATE FUNCTION budget_month_spent_0096(",
        ),
      ),
    );
    const changed = async () =>
      queryRows<{ b: string; m: string }>(
        pgx.admin,
        sql`select b.id::text as b, m.at::text as m
            from budgets b, (values (${months[0]?.at.toISOString()}::timestamptz), (${months[1]?.at.toISOString()}::timestamptz)) m(at),
                 budget_month_spent(b.id, m.at) n, budget_month_spent_0096(b.id, m.at) o
            where n.num * o.den <> o.num * n.den`,
      );
    const ops: { k: K; op: string; state: "PENDING" | "METERED" }[] = [];
    for (const k of ["A", "B"] as const)
      for (let i = 0; i < 3; i++) ops.push({ k, op: await pending(k), state: "PENDING" });
    // A reduced fraction (cost_entries_amount_canonical).
    const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));
    const amount = () => {
      const a = BigInt(1 + Math.floor(rnd() * 900));
      const b = BigInt(1 + Math.floor(rnd() * 6));
      const g = gcd(a, b);
      return [a / g, b / g];
    };
    for (let step = 0; step < 60; step++) {
      const o = ops[Math.floor(rnd() * ops.length)];
      if (o === undefined) throw new Error("no op");
      const at = (months[Math.floor(rnd() * 2)] ?? months[0])?.at ?? new Date();
      const [num = 1n, den = 1n] = amount();
      const pick = rnd();
      if (pick < 0.2) {
        // An adjustment, a credit half the time.
        await entry(o.k, o.op, rnd() < 0.5 ? -num : num, den, {
          kind: "adjustment",
          occurredAt: at,
        });
      } else if (o.state === "PENDING" && pick < 0.3) {
        // stamp_cost_rows takes overage only while the operation is PENDING.
        await entry(o.k, o.op, num, den, { kind: "overage", occurredAt: at });
      } else if (o.state === "PENDING" && pick < 0.45) {
        await meter(o.k, o.op, 1_000n, at); // an operator charges the cap
        o.state = "METERED";
      } else if (o.state === "PENDING") {
        await entry(o.k, o.op, num, den, { occurredAt: at });
      } else {
        await entry(o.k, o.op, num, den, { kind: "reconciled", level: "request", occurredAt: at });
      }
      expect(await drift(), `step ${String(step)}`).toEqual([]);
      expect(await changed(), `step ${String(step)}`).toEqual([]);
    }
    for (const k of ["A", "B"] as const)
      for (const m of months) expect(await stored(k, m.day)).toBe(await raw(k, m.day));
    // The property test did reach every rule: credits, a reconciled operation, both months.
    const [kinds] = await queryRows<{ adj: boolean; rec: boolean; neg: boolean; prev: boolean }>(
      pgx.admin,
      sql`select bool_or(kind = 'adjustment') as adj, bool_or(kind = 'reconciled') as rec,
                 bool_or(amount_num < 0) as neg, bool_or(occurred_at < ${months[0]?.day}::date) as prev
          from cost_entries`,
    );
    expect(kinds).toEqual({ adj: true, rec: true, neg: true, prev: true });
  });

  /** The real write paths, as their callers run them: the owner's rights, the session's tenant. */
  const report = (k: K, op: string, micros: bigint) =>
    withOrg(pgx.admin, ten[k].org, (tx) =>
      tx.execute(
        sql`select * from record_reported_usage(${op}::uuid, ${JSON.stringify([
          { provider: "p", provider_request_id: `r${String(++n)}`, amount_micros: String(micros) },
        ])}::jsonb)`,
      ),
    );
  const reconcile = (k: K, op: string, num: bigint, den: bigint) =>
    withOrg(pgx.admin, ten[k].org, (tx) =>
      tx.execute(
        sql`select record_reconciliation(${op}::uuid, ${String(num)}::numeric, ${String(den)}::numeric,
              'request', ${`invoice:${String(++n)}`})`,
      ),
    );

  /** A `generate` operation with its hold, PENDING, as the app (the model gateway's path). */
  const gen = (k: K) =>
    withOrg(app, ten[k].org, async (tx) => {
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          workflowId: wf[k].pop() ?? "",
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          maxInputTokens: 1_000_000,
          maxOutputTokens: 4_000,
          costCapMicros: GEN_CAP,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: ten[k].budget,
        operationId: op?.id ?? "",
        amountMicros: GEN_CAP,
        expiresAt: new Date(Date.now() + HOUR),
      });
      await startCall(tx, op?.id ?? "");
      return op?.id ?? "";
    });

  it("test 1b: the real write paths (model usage, reconciliations, reported usage below and above the cap) keep the oracle in two orgs", async () => {
    for (const k of ["D", "E"] as const) {
      const g = await gen(k);
      await withOrg(app, ten[k].org, (tx) =>
        recordUsage(tx, {
          operationId: g,
          providerRequestId: `req-${k}`,
          inputTokens: 1_200,
          outputTokens: 300,
        }),
      );
      expect(await drift()).toEqual([]);
      await reconcile(k, g, 4_000n, 3n); // replaces the metered usage (once: METERED → RECONCILED)
      expect(await drift()).toEqual([]);
      const [under, over] = [await pending(k), await pending(k)];
      await report(k, under, 500n);
      expect(await drift()).toEqual([]);
      await report(k, over, 1_500n); // metered at the cap, an overage note; blocks the budget: last
      expect(await drift()).toEqual([]);
    }
    const [seen] = await queryRows<{ rec: number; over: number; usage: number }>(
      pgx.admin,
      sql`select count(*) filter (where kind = 'reconciled')::int as rec,
                 count(*) filter (where kind = 'overage')::int as over,
                 count(*) filter (where kind = 'metered' and source_ref not like 'fixture:%'
                                    and source_ref not like 'operator:%')::int as usage
          from cost_entries ce join cost_reservations cr using (operation_id)
          where cr.budget_id in (${ten.D.budget}::uuid, ${ten.E.budget}::uuid)`,
    );
    expect(seen).toEqual({ rec: 2, over: 2, usage: 6 });
  });

  it("test 2: a reconciled entry replaces the metered ones of its month only; a second one adds; a later metered one adds nothing", async () => {
    const now = monthOf(0);
    const prev = monthOf(1);
    const before = { now: await stored("B", now.day), prev: await stored("B", prev.day) };
    const op = await pending("B", 200n);
    await entry("B", op, 100n, 1n, { occurredAt: prev.at });
    await meter("B", op, 200n, now.at);
    const add = (v: string | undefined, d: bigint) => {
      const [a = "0", b = "1"] = (v ?? "0/1").split("/");
      return (BigInt(a) + d * BigInt(b)).toString() + "/" + b;
    };
    expect(await stored("B", prev.day)).toBe(add(before.prev, 100n));
    expect(await stored("B", now.day)).toBe(add(before.now, 200n));
    await entry("B", op, 50n, 1n, { kind: "reconciled", level: "request", occurredAt: now.at });
    expect(await stored("B", now.day)).toBe(add(before.now, 50n)); // replaces 200
    expect(await stored("B", prev.day)).toBe(add(before.prev, 100n)); // the other month is unchanged
    await entry("B", op, 7n, 1n, { kind: "reconciled", level: "request", occurredAt: now.at });
    expect(await stored("B", now.day)).toBe(add(before.now, 57n));
    // A metered entry after a reconciled one adds nothing. stamp_cost_rows takes metered only
    // while PENDING, so it is written as the owner with that trigger off, and on again before commit.
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("alter table cost_entries disable trigger cost_entries_stamp");
      await c.query(
        `insert into cost_entries (id, org_id, operation_id, kind, amount_num, amount_den,
           currency, source_ref, occurred_at)
         values (gen_random_uuid(), $1, $2, 'metered', 900, 1, 'USD', 'fixture:late', $3)`,
        [ten.B.org, op, now.at],
      );
      await c.query("alter table cost_entries enable trigger cost_entries_stamp");
      await c.query("commit");
    } catch (e) {
      await c.query("rollback");
      throw e;
    } finally {
      c.release();
    }
    expect(await stored("B", now.day)).toBe(add(before.now, 57n));
    expect(await drift()).toEqual([]);
    const [trig] = await queryRows<{ on: string }>(
      pgx.admin,
      sql`select tgenabled as on from pg_trigger where tgname = 'cost_entries_stamp'`,
    );
    expect(trig?.on).toBe("O");
  });

  it("test 3: credits take the total below 0, and the reserve step still counts spent as 0", async () => {
    const op = await pending("C", 0n);
    await entry("C", op, -500n, 1n, { kind: "adjustment" });
    expect(await stored("C", monthOf(0).day)).toBe("-500/1");
    // The whole limit fits (spent floored at 0, not -500), and then nothing more does.
    await hold("C", 1_000n);
    await expectDbError(hold("C", 1n), /budget_exceeded/);
    expect(await drift()).toEqual([]);
  });

  it("test 4: an entry written before its operation's reservation exists is refused", async () => {
    // An operation and an adjustment in one transaction, before the reservation (the operation's
    // own check of its reservation is deferred to commit): the scan would count the entry once a
    // reservation appeared, so the running total refuses it now.
    await expectDbError(
      withOrg(pgx.admin, ten.A.org, async (tx) => {
        const key = `t${String(++n)}`;
        const [a] = await tx
          .insert(actions)
          .values({
            orgId: ten.A.org,
            type: "http.request",
            agentId: ten.A.agent,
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
            orgId: ten.A.org,
            kind: "action",
            actionId: a?.id ?? "",
            currency: "USD",
            costCapMicros: 1n,
          })
          .returning();
        await tx.insert(costEntries).values({
          orgId: ten.A.org,
          operationId: op?.id ?? "",
          kind: "adjustment",
          amountNum: 1n,
          amountDen: 1n,
          currency: "USD",
          sourceRef: "fixture:no-reservation",
          occurredAt: new Date(),
        });
      }),
      /the operation of an entry has no reservation/,
    );
  });

  it("test 4a: with a session time zone other than UTC, an entry just before the UTC month starts counts in the previous UTC month", async () => {
    const op = await pending("A");
    const now = monthOf(0);
    const prev = monthOf(1);
    const before = await stored("A", prev.day);
    const c = new pg.Client({ connectionString: pgx.adminPool.options.connectionString });
    await c.connect();
    try {
      await c.query("set time zone 'Pacific/Kiritimati'"); // UTC+14: local time is already the new month
      await c.query(
        `insert into cost_entries (id, org_id, operation_id, kind, amount_num, amount_den, currency, source_ref, occurred_at)
         values (gen_random_uuid(), $1, $2, 'metered', 9, 1, 'USD', 'fixture:tz', $3::date::timestamp at time zone 'UTC' - interval '1 hour')`,
        [ten.A.org, op, now.day],
      );
      // The oracle and the drift check, from the same session, also count it in the UTC month.
      const tz = await c.query<{ drift: number; raw: string; spent: string }>(
        `select (select count(*)::int from budget_month_spent_drift()) as drift,
                (select num::text || '/' || den::text from budget_month_spent_raw($1, $2::date)) as raw,
                (select num::text || '/' || den::text
                   from budget_month_spent($1, $2::date::timestamp at time zone 'UTC')) as spent`,
        [ten.A.budget, prev.day],
      );
      expect(tz.rows[0]?.drift).toBe(0);
      expect(tz.rows[0]?.raw).toBe(await raw("A", prev.day));
      expect(tz.rows[0]?.spent).toBe(await raw("A", prev.day));
    } finally {
      await c.end();
    }
    const [b = "0", d = "1"] = (before ?? "0/1").split("/");
    expect(await stored("A", prev.day)).toBe(`${String(BigInt(b) + 9n * BigInt(d))}/${d}`);
    expect(await drift()).toEqual([]);
  });

  it("test 4b: several entries of one operation in one statement (two reconciled; metered + reconciled with the status check off)", async () => {
    const day = monthOf(0);
    const multi = async (op: string, rows: [string, bigint][], stampOff: boolean) => {
      const c = new pg.Client({ connectionString: pgx.adminPool.options.connectionString });
      await c.connect();
      try {
        await c.query("begin");
        // stamp_cost_rows accepts metered only while PENDING and reconciled only while METERED;
        // the mixed statement can only be written with it off, as the owner, in this transaction.
        if (stampOff) await c.query("alter table cost_entries disable trigger cost_entries_stamp");
        const values = rows
          .map(
            (_, i) =>
              `(gen_random_uuid(), $1, $2, $${String(3 + i * 2)}, $${String(4 + i * 2)}, 1, 'USD', 'fixture:m${String(++n)}', now(), ${rows[i]?.[0] === "reconciled" ? "'request'" : "null"})`,
          )
          .join(", ");
        await c.query(
          `insert into cost_entries (id, org_id, operation_id, kind, amount_num, amount_den, currency, source_ref, occurred_at, level)
           values ${values}`,
          [ten.B.org, op, ...rows.flatMap(([kind, num]) => [kind, num.toString()])],
        );
        if (stampOff) await c.query("alter table cost_entries enable trigger cost_entries_stamp");
        await c.query("commit");
      } finally {
        await c.end();
      }
    };
    const before = await stored("B", day.day);
    const [b = "0", d = "1"] = (before ?? "0/1").split("/");
    const plus = (x: bigint) => `${String(BigInt(b) + x * BigInt(d))}/${d}`;
    // Metered 300, then two reconciled rows together: 300 is replaced by 40 + 2.
    const op1 = await pending("B", 300n);
    await meter("B", op1, 300n, day.at);
    await multi(
      op1,
      [
        ["reconciled", 40n],
        ["reconciled", 2n],
      ],
      false,
    );
    expect(await stored("B", day.day)).toBe(plus(42n));
    expect(await drift()).toEqual([]);
    // A metered and a reconciled row of a fresh operation together: only the reconciled counts.
    const op2 = await pending("B");
    await multi(
      op2,
      [
        ["metered", 500n],
        ["reconciled", 5n],
      ],
      true,
    );
    expect(await stored("B", day.day)).toBe(plus(47n));
    expect(await drift()).toEqual([]);
  });

  it("test 5: each org reads only its own rows; no runtime role writes; a row of another org's budget is refused", async () => {
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ten[k].org, (tx) =>
        queryRows<{ org_id: string }>(tx, sql`select org_id from budget_spent_months`),
      );
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen.map((r) => r.org_id))).toEqual(new Set([ten[k].org]));
    }
    for (const q of [
      sql`insert into budget_spent_months (org_id, budget_id, month, spent_num, spent_den)
          values (${ten.A.org}::uuid, ${ten.A.budget}::uuid, '2020-01-01', 0, 1)`,
      sql`update budget_spent_months set spent_num = 0, spent_den = 1`,
      sql`delete from budget_spent_months`,
    ])
      for (const role of [app, pgx.worker])
        await expectDbError(
          withOrg(role, ten.A.org, (tx) => tx.execute(q)),
          /permission denied/,
        );
    const workerSeen = await withOrg(pgx.worker, ten.A.org, (tx) =>
      queryRows<{ org_id: string }>(tx, sql`select org_id from budget_spent_months`),
    );
    expect(new Set(workerSeen.map((r) => r.org_id))).toEqual(new Set([ten.A.org]));
    await expectDbError(
      pgx.admin.execute(
        sql`insert into budget_spent_months (org_id, budget_id, month, spent_num, spent_den)
            values (${ten.B.org}::uuid, ${ten.A.budget}::uuid, '2020-01-01', 0, 1)`,
      ),
      /cross-tenant reference: budget_id/,
    );
  });

  it("test 6: the backfill rebuilds exactly the oracle's totals, and stops on an entry with no reservation", async () => {
    const chunks = readFileSync(MIGRATION, "utf8").split("--> statement-breakpoint");
    const fill = chunks.find((s) => s.includes("INSERT INTO budget_spent_months (org_id"));
    const stop = chunks.find((s) => s.includes("a stored cost entry has no reservation"));
    if (fill === undefined || stop === undefined) throw new Error("backfill not in 0112");
    const before = await queryRows<{ b: string; m: string; v: string }>(
      pgx.admin,
      sql`select budget_id::text as b, month::text as m, spent_num::text || '/' || spent_den::text as v
          from budget_spent_months order by 1, 2`,
    );
    expect(before.length).toBeGreaterThan(2);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`delete from budget_spent_months`);
      await tx.execute(sql.raw(stop));
      await tx.execute(sql.raw(fill));
    });
    // Rows whose total came back to 0 are written by the backfill as 0/1: compare non-zero rows.
    const after = await queryRows<{ b: string; m: string; v: string }>(
      pgx.admin,
      sql`select budget_id::text as b, month::text as m, spent_num::text || '/' || spent_den::text as v
          from budget_spent_months order by 1, 2`,
    );
    const nonZero = (rows: { v: string }[]) => rows.filter((r) => r.v !== "0/1");
    expect(nonZero(after)).toEqual(nonZero(before));
    expect(await drift()).toEqual([]);
  });

  it("test 7: concurrent reserves and usage writes on one budget end with the oracle's totals and no deadlock", async () => {
    const ops = await Promise.all([pending("A"), pending("A"), pending("A")]);
    await Promise.all([
      hold("A", 1_000n),
      ...ops.map((op, i) => report("A", op, BigInt(10 + i))),
      hold("A", 1_000n),
      entry("A", ops[0], -3n, 1n, { kind: "adjustment" }),
    ]);
    expect(await drift()).toEqual([]);
  });
});

// REAL POSTGRES: migration 0112 (ADR-004c §2.4) run for real on a database that stops before it.
// - It fills budget_spent_months from the entries already stored (two orgs, two UTC months,
//   credits, a reconciled operation, overage), and the oracle then agrees.
// - It stops, and changes nothing, on a stored entry whose operation has no reservation.
// - It never deadlocks with a live writer: a writer holding a budget row (a usage write: red
//   against the first 0112, finding B1 of the PR's review), a reservation (a reserve: guards
//   against taking budgets first) or an organization (a signup) while the migration starts
//   finishes without an error, and so does the migration. So does a writer holding an
//   organization row FOR UPDATE and then inserting an organization (final review S1: red while
//   the fill's foreign-key checks locked organization rows).
// - Run in one transaction after 0111, whose trigger locks on cost_events it still holds: a writer
//   that holds a budget and then writes cost_events is not a deadlock victim; the run fails as
//   busy and the writer then finishes (finding B1' of the delta review: red with lock_timeout
//   tries, the writer was the victim).
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { expect, it } from "vitest";
import { type Db, MIGRATIONS_FOLDER, budgets, withOrg } from "../src/index.js";
import * as schema from "../src/schema.js";
import { tenant } from "./action-fixtures.js";
import { type SpentTenant, spentKit } from "./budget-spent-fixtures.js";
import { createOrg } from "./fixtures.js";
import { describePg, expectDbError, queryRows } from "./pg.js";

const url = process.env.DATABASE_URL ?? "";
const HOUR = 3_600_000;

/** A copy of the migrations folder that stops before `tag`. */
const migrationsBefore = (tag: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "mig-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const file = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  journal.entries = journal.entries.slice(
    0,
    journal.entries.findIndex((e) => e.tag === tag),
  );
  writeFileSync(file, JSON.stringify(journal));
  return dir;
};
const BEFORE = {
  "0112": migrationsBefore("0112_budget_spent_months"),
  "0111": migrationsBefore("0111_admin_role_checks"),
};

const monthOf = (back: number) => {
  const now = new Date();
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
  return new Date(first.getTime() + 36 * HOUR);
};

/** A database just before 0112 (or 0111), with tenants A and B (an org, a site, a budget each). */
async function before0112(stop: keyof typeof BEFORE = "0112") {
  const name = `levyrail_test_${randomBytes(6).toString("hex")}`;
  const root = new pg.Client({ connectionString: url });
  await root.connect();
  await root.query(`create database ${name}`);
  await root.end();
  const dbUrl = new URL(url);
  dbUrl.pathname = `/${name}`;
  const adminPool = new pg.Pool({ connectionString: dbUrl.toString(), max: 5 });
  adminPool.on("error", () => undefined);
  const admin = drizzle(adminPool, { schema }) as unknown as Db;
  await migrate(admin as never, { migrationsFolder: BEFORE[stop] });
  const appPool = new pg.Pool({ connectionString: dbUrl.toString(), max: 3 });
  appPool.on("error", () => undefined);
  appPool.on("connect", (client) => {
    void client.query("set role levyrail_app");
  });
  const app = drizzle(appPool, { schema }) as unknown as Db;
  const ten = {} as Record<"A" | "B", SpentTenant>;
  for (const k of ["A", "B"] as const) {
    const org = await createOrg(admin, k);
    const t = await withOrg(app, org, (tx) => tenant(tx, k, 1, org));
    const [b] = await admin
      .insert(budgets)
      .values({ orgId: org, currency: "USD", limitMicros: 10n ** 12n })
      .returning();
    ten[k] = { ...t, budget: b?.id ?? "" };
  }
  const kit = spentKit(() => ({ admin, app }), ten);
  return {
    admin,
    adminPool,
    ten,
    kit,
    // Through 0112 only: a later migration on organizations cannot lock it while a case holds rows.
    upgrade: () =>
      migrate(admin as never, {
        migrationsFolder: migrationsBefore("0113_reserve_reads_spent_months"),
      }),
    close: async () => {
      await appPool.end();
      await adminPool.end();
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      await c.query(`drop database ${name} with (force)`);
      await c.end();
    },
  };
}

/** Waits until the migration has failed a try and pauses before the next (NOWAIT tries). */
const retrying = async (admin: Db) => {
  for (let i = 0; i < 400; i++) {
    const [w] = await queryRows<{ n: number }>(
      admin,
      sql`select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event = 'PgSleep'`,
    );
    if ((w?.n ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("the migration never retried");
};
/** Past deadlock_timeout: a deadlock would have been found by then. */
const pastDeadlockCheck = async (admin: Db) => {
  const [d] = await queryRows<{ ms: number }>(
    admin,
    sql`select (extract(epoch from current_setting('deadlock_timeout')::interval) * 1000)::int as ms`,
  );
  await new Promise((r) => setTimeout(r, (d?.ms ?? 1_000) + 300));
};

describePg("migration 0112 on a database that has entries (real Postgres)", () => {
  it("fills the table with exactly the oracle's totals for two orgs and two months", async () => {
    const d = await before0112();
    try {
      const { entry, meter, pending } = d.kit;
      for (const k of ["A", "B"] as const) {
        const a = await pending(k);
        await entry(k, a, 300n, 1n, { occurredAt: monthOf(0) });
        await entry(k, a, 7n, 3n, { occurredAt: monthOf(1) });
        await entry(k, a, -50n, 1n, { kind: "adjustment", occurredAt: monthOf(1) });
        await entry(k, a, 40n, 1n, { kind: "overage", occurredAt: monthOf(0) });
        const b = await pending(k);
        await meter(k, b, 1_000n, monthOf(0));
        await entry(k, b, 999n, 2n, {
          kind: "reconciled",
          level: "request",
          occurredAt: monthOf(0),
        });
      }
      await d.upgrade();
      const rows = await queryRows<{ b: string; m: string; v: string }>(
        d.admin,
        sql`select s.budget_id::text as b, s.month::text as m,
                   s.spent_num::text || '/' || s.spent_den::text as v
            from budget_spent_months s order by 1, 2`,
      );
      expect(rows).toHaveLength(4);
      const expected = new Map([
        [0, "1599/2"], // 300 metered + 999/2 reconciled (replacing the 1 000 at cap) + no overage
        [1, "-143/3"], // 7/3 − 50
      ]);
      for (const k of ["A", "B"] as const)
        for (const [back, v] of expected) {
          const day = monthOf(back).toISOString().slice(0, 8) + "01";
          expect(rows.find((r) => r.b === d.ten[k].budget && r.m === day)?.v).toBe(v);
        }
      expect(await queryRows(d.admin, sql`select * from budget_month_spent_drift()`)).toEqual([]);
    } finally {
      await d.close();
    }
  });

  it("stops on a stored entry whose operation has no reservation, and changes nothing", async () => {
    const d = await before0112();
    try {
      const op = await d.kit.pending("A");
      await d.kit.entry("A", op, 5n, 1n, { kind: "adjustment" });
      // An orphan, as no writer could store one: its reservation removed by the owner.
      const c = await d.adminPool.connect();
      try {
        await c.query("begin");
        await c.query("set local session_replication_role = replica");
        await c.query("delete from cost_reservations where operation_id = $1", [op]);
        await c.query("commit");
      } finally {
        c.release();
      }
      await expectDbError(d.upgrade(), /a stored cost entry has no reservation/);
      const [t] = await queryRows<{ t: string | null }>(
        d.admin,
        sql`select to_regclass('budget_spent_months')::text as t`,
      );
      expect(t?.t).toBeNull();
    } finally {
      await d.close();
    }
  });

  // Each writer takes its first lock, the migration starts, the writer then takes the rest and
  // commits. Without the lock loop at the top of 0112 the first one deadlocks.
  const writers: [
    string,
    (c: pg.PoolClient, b: string, r: string) => (() => Promise<unknown>)[],
  ][] = [
    [
      "a usage write (budget, then reservation, then entry)",
      (c, b, r) => [
        () => c.query(`select 1 from budgets where id = $1 for update`, [b]),
        () => c.query(`select 1 from cost_reservations where operation_id = $1 for update`, [r]),
      ],
    ],
    [
      "a reserve (reservation, then budget)",
      (c, b) => [
        () => c.query(`lock table cost_reservations in row exclusive mode`),
        () => c.query(`select 1 from budgets where id = $1 for update`, [b]),
      ],
    ],
    [
      "a signup (organization, then budget)",
      (c, b) => [
        () => c.query(`lock table organizations in row exclusive mode`),
        () => c.query(`select 1 from budgets where id = $1 for update`, [b]),
      ],
    ],
  ];
  for (const [label, steps] of writers)
    it(`no deadlock with ${label} that runs while the migration starts`, async () => {
      const d = await before0112();
      const c = await d.adminPool.connect();
      try {
        const op = await d.kit.pending("A");
        // A stored entry: the backfill then locks budget A's row (its foreign-key check).
        await d.kit.entry("A", op, 1n, 1n);
        await c.query("begin");
        const [first, second] = steps(c, d.ten.A.budget, op);
        await first?.();
        const upgrading = d.upgrade();
        await retrying(d.admin);
        await second?.();
        await c.query(
          `insert into cost_entries (id, org_id, operation_id, kind, amount_num, amount_den,
             currency, source_ref, occurred_at)
           values (gen_random_uuid(), $1, $2, 'adjustment', 9, 1, 'USD', 'fixture:w', now())`,
          [d.ten.A.org, op],
        );
        await pastDeadlockCheck(d.admin);
        await c.query("commit");
        await upgrading;
        expect(await queryRows(d.admin, sql`select * from budget_month_spent_drift()`)).toEqual([]);
      } finally {
        c.release();
        await d.close();
      }
    });

  it("run in one transaction after 0111: a writer holding a budget, then writing cost_events, is no deadlock victim; the run fails as busy", async () => {
    const d = await before0112("0111");
    const c = await d.adminPool.connect();
    try {
      const op = await d.kit.pending("A");
      await d.kit.entry("A", op, 1n, 1n);
      await c.query("begin");
      await c.query(`select 1 from budgets where id = $1 for update`, [d.ten.A.budget]);
      const upgrading = d.upgrade();
      // 0111 has run (its trigger locks on cost_events are held) and 0112 is retrying.
      await retrying(d.admin);
      // As record_usage's insert: waits on the run's cost_events lock until the run ends.
      const write = c.query(`lock table cost_events in row exclusive mode`);
      // The writer does wait on the run (0111's lock), not on nothing.
      for (let i = 0; ; i++) {
        const [w] = await queryRows<{ n: number }>(
          d.admin,
          sql`select count(*)::int as n from pg_locks
              where not granted and relation = 'cost_events'::regclass`,
        );
        if ((w?.n ?? 0) > 0) break;
        if (i > 200) throw new Error("the writer never waited on cost_events");
        await new Promise((r) => setTimeout(r, 10));
      }
      await expectDbError(upgrading, /the cost tables stayed busy/);
      await write; // no deadlock_detected
      await c.query("commit");
      const [t] = await queryRows<{ t: string | null }>(
        d.admin,
        sql`select to_regclass('budget_spent_months')::text as t`,
      );
      expect(t?.t).toBeNull();
    } finally {
      c.release();
      await d.close();
    }
  }, 60_000);

  it("no deadlock with a writer holding an organization row FOR UPDATE, then inserting an organization", async () => {
    const d = await before0112();
    const c = await d.adminPool.connect();
    try {
      const op = await d.kit.pending("A");
      await d.kit.entry("A", op, 1n, 1n); // the fill then has a row of org A
      await c.query("begin");
      await c.query(`select 1 from organizations where id = $1 for update`, [d.ten.A.org]);
      const run = { settled: false };
      const upgrading = d.upgrade().then(
        () => "migrated",
        (e: unknown) => e,
      );
      void upgrading.finally(() => {
        run.settled = true;
      });
      // Until the run ends, or waits on a lock (as the fill's row checks once did on org A).
      for (let i = 0; !run.settled; i++) {
        const [w] = await queryRows<{ n: number }>(
          d.admin,
          sql`select count(*)::int as n from pg_locks l join pg_stat_activity a using (pid)
              where not l.granted and a.datname = current_database()`,
        );
        if ((w?.n ?? 0) > 0 || i > 500) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const write = c.query(
        `insert into organizations (id, name, kind) values (gen_random_uuid(), 'W', 'seller')`,
      );
      await pastDeadlockCheck(d.admin);
      expect(await upgrading).toBe("migrated");
      await write; // no deadlock_detected
      await c.query("commit");
      expect(await queryRows(d.admin, sql`select * from budget_month_spent_drift()`)).toEqual([]);
    } finally {
      c.release();
      await d.close();
    }
  });

  it("with rows of two orgs and both organization rows held FOR UPDATE, the run ends with both foreign keys validated", async () => {
    const d = await before0112();
    const c = await d.adminPool.connect();
    try {
      for (const k of ["A", "B"] as const) {
        const op = await d.kit.pending(k);
        await d.kit.entry(k, op, 1n, 1n);
      }
      await c.query("begin");
      await c.query(`select 1 from organizations where id = any($1::uuid[]) for update`, [
        [d.ten.A.org, d.ten.B.org],
      ]);
      const upgrading = d.upgrade().then(
        () => "migrated",
        (e: unknown) => e,
      );
      await pastDeadlockCheck(d.admin);
      expect(await upgrading).toBe("migrated");
      await c.query("commit");
      const [v] = await queryRows<{ n: number }>(
        d.admin,
        sql`select count(*)::int as n from pg_constraint
            where conrelid = 'budget_spent_months'::regclass and contype = 'f' and convalidated`,
      );
      expect(v?.n).toBe(2);
      const rows = await queryRows<{ org_id: string }>(
        d.admin,
        sql`select org_id from budget_spent_months order by org_id`,
      );
      expect(rows.map((r) => r.org_id).sort()).toEqual([d.ten.A.org, d.ten.B.org].sort());
      expect(await queryRows(d.admin, sql`select * from budget_month_spent_drift()`)).toEqual([]);
    } finally {
      c.release();
      await d.close();
    }
  }, 60_000);
});

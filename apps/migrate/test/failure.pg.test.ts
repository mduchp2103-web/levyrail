// REAL POSTGRES, F16-36. What the job says when a migration fails or the connection drops: the file
// and PostgreSQL's code, never the statement, a value, the server's text or the connection.
// Two-tenant data: N/A (migration bookkeeping; no tenant row is read or written).
import { randomBytes } from "node:crypto";
import { MIGRATIONS_FOLDER } from "@levyrail/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrateConfig, migrateDiagnostic } from "../src/config.js";
import { migrationNames } from "../src/failure.js";
import { runMigrations } from "../src/main.js";

const admin = process.env.DATABASE_URL;
if (admin === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");

const suffix = randomBytes(5).toString("hex");
const owner = `levyrail_fown_${suffix}`;
const PASSWORD = `own-canary-${randomBytes(12).toString("hex")}`;
const databases: string[] = [];
const urlFor = (db: string, user?: string) => {
  const u = new URL(admin ?? "postgres://x@localhost/x");
  u.pathname = `/${db}`;
  if (user !== undefined) {
    u.username = user;
    u.password = PASSWORD;
  }
  return u.toString();
};
async function withClient<T>(url: string, f: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await f(c);
  } finally {
    await c.end();
  }
}

describe.skipIf(admin === undefined)("migration job: what a failure says (real PostgreSQL)", () => {
  beforeAll(async () => {
    await withClient(admin ?? "", async (c) => {
      await c.query(
        `do $$ begin begin create role levyrail_app nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end; end $$`,
      );
      await c.query(`create role ${owner} login createrole password '${PASSWORD}'`);
    });
  });
  afterAll(async () => {
    await withClient(admin ?? "", async (c) => {
      for (const db of databases) await c.query(`drop database if exists ${db} with (force)`);
      await c.query(`drop role if exists ${owner}`);
    });
  });

  const fresh = async () => {
    const db = `levyrail_fail_${randomBytes(5).toString("hex")}`;
    await withClient(admin ?? "", (c) => c.query(`create database ${db} owner ${owner}`));
    databases.push(db);
    return db;
  };
  const line = (db: string, onBusy: (line: string) => void = () => undefined) =>
    runMigrations(
      loadMigrateConfig({
        LEVYRAIL_ENV: "development",
        MIGRATION_DATABASE_URL: urlFor(db, owner),
        LEVYRAIL_RUNTIME_ROLE: `levyrail_frt_${suffix}`,
      }),
      { pauseMs: 20, onBusy },
    ).then(
      () => "no error",
      (e: unknown) => migrateDiagnostic(e),
    );

  it("a statement that fails: its migration and its SQLSTATE; nothing was applied", async () => {
    const db = await fresh();
    // The first migration makes `organizations`; here the name is taken, and the table holds a value.
    await withClient(urlFor(db, owner), (c) =>
      c.query(`create table organizations as select 'row-canary'::text as v`),
    );
    const text = await line(db);
    expect(text).toMatch(
      /^MigrateError: a statement of migration 0000_[a-z0-9_]+ failed \(42P07\); no migration of this run was applied$/,
    );
    expect(text).not.toMatch(/canary|organizations|CREATE/);
    const rows = await withClient(urlFor(db), (c) =>
      c.query("select count(*)::int as n from drizzle.__drizzle_migrations"),
    );
    expect(rows.rows).toEqual([{ n: 0 }]);
  }, 60_000);

  it("a connection that drops while the job waits: one line with the code, and no raw stack", async () => {
    const db = await fresh();
    const text = await withClient(urlFor(db), async (holder) => {
      await holder.query("select pg_advisory_lock(hashtext('levyrail.migrate'))");
      const job = line(db);
      for (let i = 0; i < 200; i++) {
        const r = await holder.query(
          "select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and usename = $2 and wait_event = 'advisory'",
          [db, owner],
        );
        if (r.rowCount === 1) break;
        await new Promise((done) => setTimeout(done, 25));
      }
      return job;
    });
    // the server says why it ended the session; a cut without a word has the driver's error
    expect(text).toBe("migration job stopped: unexpected error (57P01; details withheld)");
  }, 60_000);

  /** Another session is about to make a table of the first migration, so the job waits for it. */
  const inTheWay = async (
    db: string,
    f: (letGo: () => Promise<unknown>) => Promise<void>,
  ): Promise<void> => {
    await withClient(urlFor(db), (c) =>
      c.query(`alter role ${owner} in database ${db} set lock_timeout = '150ms'`),
    );
    await withClient(urlFor(db, owner), async (other) => {
      await other.query("begin");
      await other.query("create table organizations (v text)");
      await f(() => other.query("rollback"));
    });
  };
  const recorded = async (db: string) =>
    (
      await withClient(urlFor(db), (c) =>
        c.query<{ n: number }>("select count(*)::int as n from drizzle.__drizzle_migrations"),
      )
    ).rows[0]?.n;

  it("F16-33: a lock that is taken is tried again, and every migration is applied once", async () => {
    const db = await fresh();
    const said: string[] = [];
    await inTheWay(db, async (letGo) => {
      let free: Promise<unknown> = Promise.resolve();
      const text = await line(db, (l) => {
        said.push(l);
        free = letGo();
      });
      await free;
      expect(text).not.toMatch(/55P03/);
    });
    expect(said).toEqual([
      expect.stringMatching(
        /^busy, trying again \(2 of 3\): a statement of migration 0000_[a-z0-9_]+ failed \(55P03\); no migration of this run was applied$/,
      ),
    ]);
    expect(await recorded(db)).toBe(migrationNames(MIGRATIONS_FOLDER).length);
  }, 60_000);

  it("F16-33: it gives up after the third try, with nothing applied", async () => {
    const db = await fresh();
    const said: string[] = [];
    await inTheWay(db, async () => {
      expect(await line(db, (l) => said.push(l))).toMatch(/0000_[a-z0-9_]+ failed \(55P03\)/);
    });
    expect(said).toHaveLength(2);
    expect(await recorded(db)).toBe(0);
  }, 60_000);

  it("a connection that drops inside a migration: it says so, and a new run is safe", async () => {
    const db = await fresh();
    const text = await withClient(urlFor(db, owner), async (holder) => {
      await holder.query("begin");
      await holder.query("create table organizations (v text)");
      const job = line(db);
      await withClient(urlFor(db), async (c) => {
        for (let i = 0; i < 200; i++) {
          const r = await c.query(
            "select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and usename = $2 and wait_event_type = 'Lock'",
            [db, owner],
          );
          if (r.rowCount === 1) break;
          await new Promise((done) => setTimeout(done, 25));
        }
      });
      const said = await job;
      await holder.query("rollback");
      return said;
    });
    expect(text).toBe(
      "MigrateError: the connection was lost while the migrations ran (no code); all of this run's migrations were applied or none, and a new run is safe",
    );
    const rows = await withClient(urlFor(db), (c) =>
      c.query("select count(*)::int as n from drizzle.__drizzle_migrations"),
    );
    expect(rows.rows).toEqual([{ n: 0 }]);
  }, 60_000);
});

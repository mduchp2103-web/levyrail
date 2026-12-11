// REAL POSTGRES, issue #285. The job against a database whose recorded migration history is not
// the build's: drizzle's migrator would skip the missing files silently and the job reported
// success. Run as a NON-superuser owner, like a managed PostgreSQL (ADR-003).
// Two-tenant data: N/A (migration bookkeeping; no tenant row is read or written).
import { randomBytes } from "node:crypto";
import { MIGRATIONS_FOLDER } from "@levyrail/db";
import { readMigrationFiles } from "drizzle-orm/migrator";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MigrateError, loadMigrateConfig, migrateDiagnostic } from "../src/config.js";
import { HISTORY_DIVERGED, HISTORY_INCOMPLETE } from "../src/history.js";
import { runMigrations } from "../src/main.js";

const admin = process.env.DATABASE_URL;
if (admin === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");

const suffix = randomBytes(5).toString("hex");
const owner = `levyrail_hown_${suffix}`;
const role = `levyrail_hrt_${suffix}`;
const workerLogin = `levyrail_hwk_${suffix}`;
const WORKER_PASSWORD = `wk-canary-${randomBytes(12).toString("hex")}`;
const OWNER_PASSWORD = `own-canary-${randomBytes(12).toString("hex")}`;
const PASSWORD = `pw-canary-${randomBytes(12).toString("hex")}`;
const FOREIGN = "f".repeat(64); // a hash no file of the build has
const databases: string[] = [];
const urlFor = (db: string, user?: string, password?: string) => {
  const u = new URL(admin ?? "postgres://x@localhost/x");
  u.pathname = `/${db}`;
  if (user !== undefined) u.username = user;
  if (password !== undefined) u.password = password;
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

describe.skipIf(admin === undefined)(
  "migration job: the recorded history (real PostgreSQL, #285)",
  () => {
    const local = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });
    const newest = local.at(-1);
    if (newest === undefined) throw new Error("the build has no migration");

    const fresh = async (): Promise<string> => {
      const db = `levyrail_hist_${randomBytes(5).toString("hex")}`;
      await withClient(admin ?? "", (c) => c.query(`create database ${db} owner ${owner}`));
      databases.push(db);
      return db;
    };
    const env = (db: string) => ({
      LEVYRAIL_ENV: "production",
      MIGRATION_DATABASE_URL: urlFor(db, owner, OWNER_PASSWORD),
      LEVYRAIL_RUNTIME_ROLE: role,
      LEVYRAIL_RUNTIME_ROLE_PASSWORD: PASSWORD,
      LEVYRAIL_WORKER_RUNTIME_ROLE: workerLogin,
      LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: WORKER_PASSWORD,
    });
    const run = (db: string) => runMigrations(loadMigrateConfig(env(db)));
    const asOwner = <T>(db: string, f: (c: pg.Client) => Promise<T>) =>
      withClient(urlFor(db, owner, OWNER_PASSWORD), f);
    const refusal = async (db: string): Promise<string> => {
      const e: unknown = await run(db).then(
        () => null,
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(MigrateError);
      const line = migrateDiagnostic(e);
      // fixed text: no hash, no time, no connection detail
      expect(line).not.toContain(FOREIGN);
      expect(line).not.toContain(newest.hash);
      expect(line).not.toContain(OWNER_PASSWORD);
      return (e as Error).message;
    };

    beforeAll(async () => {
      await withClient(admin ?? "", async (c) => {
        await c.query(
          `do $$ begin begin create role levyrail_app nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end; end $$`,
        );
        await c.query(`create role ${owner} login createrole password '${OWNER_PASSWORD}'`);
        await c.query(`grant levyrail_app to ${owner} with admin option`);
        // The group is made by migration 0107 in the first database of the cluster; the owner of this
        // one needs ADMIN on it to make the worker login (ADR-003 check 1).
        await c.query(
          `do $$ begin if exists (select 1 from pg_roles where rolname = 'levyrail_worker') then execute format('grant levyrail_worker to %I with admin option', '${owner}'); end if; end $$`,
        );
      });
    }, 60_000);
    afterAll(async () => {
      await withClient(admin ?? "", async (c) => {
        for (const db of databases) await c.query(`drop database if exists ${db} with (force)`);
        await c.query(`drop role if exists ${role}`);
        await c.query(`drop role if exists ${workerLogin}`);
        await c.query(`drop role if exists ${owner}`);
      });
    });

    it("the build's newest migration is missing behind a later foreign row: the job fails instead of reporting success", async () => {
      const db = await fresh();
      await run(db);
      await asOwner(db, async (c) => {
        await c.query("delete from drizzle.__drizzle_migrations where hash = $1", [newest.hash]);
        await c.query(
          "insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)",
          [FOREIGN, String(newest.folderMillis + 60_000)],
        );
      });
      expect(await refusal(db)).toBe(HISTORY_INCOMPLETE);
      expect(await refusal(db)).toBe(HISTORY_INCOMPLETE); // every run, not once
    }, 180_000);

    it("a foreign migration inside the build's range is another history, also on a complete database", async () => {
      const db = await fresh();
      await run(db);
      await asOwner(db, (c) =>
        c.query("insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)", [
          FOREIGN,
          String(newest.folderMillis - 1),
        ]),
      );
      expect(await refusal(db)).toBe(HISTORY_DIVERGED);
    }, 180_000);

    it("another history is refused before anything is applied on top of it", async () => {
      const db = await fresh();
      const first = local[0];
      if (first === undefined) throw new Error("no migration");
      await asOwner(db, async (c) => {
        // What drizzle creates, holding one migration this build does not have.
        await c.query("create schema drizzle");
        await c.query(
          "create table drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)",
        );
        await c.query(
          "insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)",
          [FOREIGN, String(first.folderMillis)],
        );
      });
      expect(await refusal(db)).toBe(HISTORY_DIVERGED);
      await asOwner(db, async (c) => {
        const rows = await c.query<{ n: string }>(
          "select count(*)::text as n from drizzle.__drizzle_migrations",
        );
        expect(rows.rows[0]?.n).toBe("1"); // no file of the build was applied
        const tables = await c.query<{ n: string }>(
          "select count(*)::text as n from pg_tables where schemaname = 'public'",
        );
        expect(tables.rows[0]?.n).toBe("0");
      });
    }, 180_000);

    it("a database that a newer build migrated (rollback by SHA) is accepted: later rows only", async () => {
      const db = await fresh();
      const first = await run(db);
      await asOwner(db, (c) =>
        c.query("insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)", [
          FOREIGN,
          String(newest.folderMillis + 60_000),
        ]),
      );
      const again = await run(db);
      expect(again.runtimeRole).toBe(first.runtimeRole);
    }, 180_000);
  },
);

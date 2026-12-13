/**
 * REAL POSTGRES test group (files named *.pg.test.ts).
 * Roles and row-level security need a real server; PGlite always runs as superuser.
 * Set DATABASE_URL to a superuser connection (CI runs a postgres:17 service).
 */
import { randomBytes } from "node:crypto";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { describe } from "vitest";
import { type Db, MIGRATIONS_FOLDER } from "../src/index.js";
import * as schema from "../src/schema.js";

const url = process.env.DATABASE_URL;
if (url === undefined && process.env.CI !== undefined) {
  throw new Error(
    "DATABASE_URL must be set in CI: the real-Postgres test group may not be skipped",
  );
}

export const describePg = describe.skipIf(url === undefined);

export interface FreshPostgres {
  /** Superuser connection: owns the tables, used for setup and for tampering. */
  admin: Db;
  adminPool: pg.Pool;
  /** Application connection: every session runs as `levyrail_app` (RLS applies). */
  app: Db;
  /** The worker's connection: every session runs as `levyrail_worker` (ADR-015 §2.2). */
  worker: Db;
  close: () => Promise<void>;
}

/** Creates a throwaway database, migrates it, and returns admin and app connections. */
export async function freshPostgres(): Promise<FreshPostgres> {
  if (url === undefined) throw new Error("DATABASE_URL not set");
  const name = `levyrail_test_${randomBytes(6).toString("hex")}`;
  const root = new pg.Client({ connectionString: url });
  await root.connect();
  await root.query(`create database ${name}`);
  await root.end();

  const dbUrl = new URL(url);
  dbUrl.pathname = `/${name}`;
  const adminPool = new pg.Pool({ connectionString: dbUrl.toString() });
  adminPool.on("error", ignore);
  const admin = drizzle(adminPool, { schema });
  await migrate(admin, { migrationsFolder: MIGRATIONS_FOLDER });

  const appPool = new pg.Pool({ connectionString: dbUrl.toString(), max: 25 });
  appPool.on("error", ignore);
  appPool.on("connect", (client) => {
    void client.query("set role levyrail_app");
  });
  const app = drizzle(appPool, { schema });
  const workerPool = new pg.Pool({ connectionString: dbUrl.toString(), max: 25 });
  workerPool.on("error", ignore);
  workerPool.on("connect", (client) => {
    void client.query("set role levyrail_worker");
  });
  const worker = drizzle(workerPool, { schema });

  return {
    admin,
    adminPool,
    app,
    worker,
    close: async () => {
      await appPool.end();
      await workerPool.end();
      await adminPool.end();
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      await waitForNoBackends(c, name);
      await c.query(`drop database ${name} with (force)`);
      await c.end();
    },
  };
}

/**
 * pool.end() resolves once its clients are removed, before their backends have gone. Dropping the
 * database `with (force)` then terminates a backend whose client is already ending and has no
 * error listener left: an unhandled 57P01 in vitest (issue #1348). So wait, up to 5 s, until no
 * backend of the test database is left; `force` stays for anything a test leaked.
 */
async function waitForNoBackends(c: pg.Client, name: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const r = await c.query<{ n: number }>(
      "select count(*)::int as n from pg_stat_activity where datname = $1",
      [name],
    );
    if ((r.rows[0]?.n ?? 0) === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// Idle clients are terminated when the test database is dropped; that is expected.
const ignore = (): void => undefined;

/** Runs raw SQL on node-postgres-backed Drizzle and returns the rows. */
export async function queryRows<T>(db: Db, query: SQL): Promise<T[]> {
  const result: unknown = await db.execute(query);
  return (result as { rows: T[] }).rows;
}

/** Drizzle wraps driver errors; match against the whole cause chain. */
export async function expectDbError(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
  } catch (err) {
    const messages: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) messages.push(e.message);
    if (!messages.some((m) => pattern.test(m))) {
      throw new Error(`Expected error matching ${String(pattern)}, got: ${messages.join(" <- ")}`, {
        cause: err,
      });
    }
    return;
  }
  throw new Error(`Expected error matching ${String(pattern)}, but the query succeeded`);
}

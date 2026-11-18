/**
 * REAL POSTGRES test group (files named *.pg.test.ts): the service running as the
 * application role `levyrail_app`, where row-level security applies (PGlite is superuser).
 * Set DATABASE_URL to a superuser connection (CI runs a postgres:17 service).
 */
import { randomBytes } from "node:crypto";
import { type Db, MIGRATIONS_FOLDER } from "@levyrail/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { describe } from "vitest";

const url = process.env.DATABASE_URL;
if (url === undefined && process.env.CI !== undefined) {
  throw new Error(
    "DATABASE_URL must be set in CI: the real-Postgres test group may not be skipped",
  );
}

export const describePg = describe.skipIf(url === undefined);

export interface FreshPostgres {
  /** Superuser connection: owns the tables, used for setup. */
  admin: Db;
  /** Application connection: every session runs as `levyrail_app` (RLS applies). */
  app: Db;
  close: () => Promise<void>;
}

const ignore = (): void => undefined;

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
  const admin = drizzle(adminPool);
  await migrate(admin, { migrationsFolder: MIGRATIONS_FOLDER });

  const appPool = new pg.Pool({ connectionString: dbUrl.toString(), max: 10 });
  appPool.on("error", ignore);
  appPool.on("connect", (client) => {
    void client.query("set role levyrail_app");
  });
  const app = drizzle(appPool);

  return {
    admin: admin as unknown as Db,
    app: app as unknown as Db,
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

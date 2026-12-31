/**
 * REAL POSTGRES test group (files named *.pg.test.ts).
 * Roles and row-level security need a real server; PGlite always runs as superuser.
 * Set DATABASE_URL to a superuser connection (CI runs a postgres:17 service).
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

/**
 * Creates a throwaway database and returns admin and app connections.
 *
 * By default the database is a copy (`create database … template …`) of one template database
 * that this process migrated once, or found already migrated (see `ensureTemplate`): a native
 * copy takes milliseconds, a full migration about a second. `{ fromTemplate: false }`, or
 * LEVYRAIL_TEST_MIGRATE_EACH=1 for the whole run, migrates the new database itself instead.
 * Tests of the migrations themselves create and migrate their own databases and do not use this.
 */
export async function freshPostgres(
  options: { fromTemplate?: boolean } = {},
): Promise<FreshPostgres> {
  if (url === undefined) throw new Error("DATABASE_URL not set");
  const fromTemplate =
    (options.fromTemplate ?? true) && process.env.LEVYRAIL_TEST_MIGRATE_EACH !== "1";
  const name = `levyrail_test_${randomBytes(6).toString("hex")}`;
  const root = new pg.Client({ connectionString: url });
  await root.connect();
  try {
    if (fromTemplate) await createFromTemplate(root, name);
    else await root.query(`create database ${name}`);
  } finally {
    await root.end();
  }

  const dbUrl = new URL(url);
  dbUrl.pathname = `/${name}`;
  const adminPool = new pg.Pool({ connectionString: dbUrl.toString() });
  adminPool.on("error", ignore);
  const admin = drizzle(adminPool, { schema });
  if (!fromTemplate) await migrate(admin, { migrationsFolder: MIGRATIONS_FOLDER });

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
      await waitUntilUnused(c, name);
      await c.query(`drop database ${name} with (force)`);
      await c.end();
    },
  };
}

/**
 * A pool's end() resolves once its clients have sent Terminate, before their backends have gone.
 * A forced drop in that window ends them with FATAL 57P01, which reaches a client that has no
 * listener any more (#1348); a rename or a template copy fails while they are there. So wait, at
 * most 5 s, until none is left.
 */
async function waitUntilUnused(c: pg.Client, name: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const r = await c.query<{ n: string }>(
      "select count(*)::text as n from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()",
      [name],
    );
    if (r.rows[0]?.n === "0") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Template databases are named by a hash of the migrations and of this file (`templateName`). */
const TEMPLATE_PREFIX = "levyrail_tmpl_";
/**
 * A template is being migrated under this name, renamed only once complete. The name carries
 * the build's start time in milliseconds: `levyrail_tmplbuild_<ms>_<random>`.
 */
const BUILD_PREFIX = "levyrail_tmplbuild_";
/**
 * Serializes template builds across processes and test runs on one server. Advisory locks belong
 * to one database, so the lock is always taken in MAINTENANCE_DATABASE, whatever database
 * DATABASE_URL names: two runs against different databases of one server still exclude each other.
 */
export const TEMPLATE_LOCK = 7_340_221_001;
export const MAINTENANCE_DATABASE = "postgres";
/** Another template not used for this long is from older migrations: it is dropped. */
const STALE_AFTER_MS = 60 * 60 * 1000;
/** A template's last-use stamp is rewritten only when older than this. */
const STAMP_FRESH_MS = 10 * 60 * 1000;
/** A build database this old, with nobody connected, is a crash's leftover: it is dropped. */
export const LEFTOVER_BUILD_AFTER_MS = 10 * 60 * 1000;

/** sha256 over the path and bytes of every file in the migrations folder, sorted by path. */
export function migrationsHash(folder: string = MIGRATIONS_FOLDER): string {
  const hash = createHash("sha256");
  const files = readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((f) => statSync(join(folder, f)).isFile())
    .sort();
  for (const f of files) {
    hash
      .update(f)
      .update("\0")
      .update(readFileSync(join(folder, f)))
      .update("\0");
  }
  return hash.digest("hex").slice(0, 20);
}

/** This file: the code that builds and copies the template. */
export const HELPER_FILE = fileURLToPath(import.meta.url);

/**
 * The template database's name: a hash of the migrations folder and of this helper's own source,
 * so a change to either (a migration, or how the template is built) never reuses an old template.
 */
export function templateName(
  folder: string = MIGRATIONS_FOLDER,
  helperSource: Buffer = readFileSync(HELPER_FILE),
): string {
  const hash = createHash("sha256")
    .update(migrationsHash(folder))
    .update("\0")
    .update(helperSource)
    .digest("hex");
  return `${TEMPLATE_PREFIX}${hash.slice(0, 20)}`;
}

let template: Promise<string> | undefined;

/** The name of the migrated template database, built at most once per process. */
function templateDatabase(): Promise<string> {
  if (template === undefined) {
    const p = ensureTemplate();
    template = p;
    p.catch(() => {
      if (template === p) template = undefined;
    });
  }
  return template;
}

/** A connection to the maintenance database of the server DATABASE_URL (or `base`) names. */
function maintenanceClient(base: string): pg.Client {
  const u = new URL(base);
  u.pathname = `/${MAINTENANCE_DATABASE}`;
  return new pg.Client({ connectionString: u.toString() });
}

/**
 * Makes sure the template for the current migrations exists and returns its name. Under an
 * advisory lock taken in the maintenance database, so only one process on the server builds it:
 * it is migrated under a temporary name and renamed when complete, so a crashed build never leaves
 * a half-migrated template. Nothing connects to the template after it is built: it accepts no
 * connections, so a copy is never refused because someone is connected to it. Templates of other
 * migrations unused for an hour, and builds left by a crash, are dropped.
 */
export async function ensureTemplate(base: string | undefined = url): Promise<string> {
  if (base === undefined) throw new Error("DATABASE_URL not set");
  const name = templateName();
  const root = maintenanceClient(base);
  await root.connect();
  try {
    await root.query("select pg_advisory_lock($1)", [TEMPLATE_LOCK]);
    const [found] = (
      await root.query<{ used: string | null }>(
        "select shobj_description(oid, 'pg_database') as used from pg_database where datname = $1",
        [name],
      )
    ).rows;
    if (found === undefined) {
      await dropLeftoverBuilds(root, Date.now());
      const build = `${BUILD_PREFIX}${String(Date.now())}_${randomBytes(6).toString("hex")}`;
      await root.query(`create database ${build}`);
      const buildUrl = new URL(base);
      buildUrl.pathname = `/${build}`;
      const pool = new pg.Pool({ connectionString: buildUrl.toString(), max: 1 });
      pool.on("error", ignore);
      try {
        await migrate(drizzle(pool, { schema }), { migrationsFolder: MIGRATIONS_FOLDER });
      } finally {
        await pool.end();
      }
      await waitUntilUnused(root, build);
      await root.query(`alter database ${build} rename to ${name}`);
      await root.query(`alter database ${name} with is_template true allow_connections false`);
    }
    if (found === undefined || !(Date.now() - Number(found.used ?? 0) < STAMP_FRESH_MS)) {
      await root.query(`comment on database ${name} is '${String(Date.now())}'`);
    }
    for (const d of await databasesLike(root, TEMPLATE_PREFIX)) {
      if (d.datname === name || Date.now() - Number(d.used ?? 0) < STALE_AFTER_MS) continue;
      await root.query(`alter database ${d.datname} with is_template false`);
      await root.query(`drop database ${d.datname} with (force)`);
    }
    return name;
  } finally {
    await root.query("select pg_advisory_unlock($1)", [TEMPLATE_LOCK]).catch(ignore);
    await root.end();
  }
}

/**
 * Drops build databases a crashed build left: only those whose name says they were started more
 * than LEFTOVER_BUILD_AFTER_MS before `now` and that nobody is connected to. A build of another
 * run (another checkout, another DATABASE_URL on this server) is never dropped while it migrates.
 * A name without a start time is left alone. The drop is not forced: a session that connects in
 * between makes it fail, and the database stays.
 */
export async function dropLeftoverBuilds(root: pg.Client, now: number): Promise<string[]> {
  const dropped: string[] = [];
  for (const { datname } of await databasesLike(root, BUILD_PREFIX)) {
    const started = /^levyrail_tmplbuild_(\d{13})_[0-9a-f]+$/.exec(datname)?.[1];
    if (started === undefined || now - Number(started) < LEFTOVER_BUILD_AFTER_MS) continue;
    const busy = await root.query("select 1 from pg_stat_activity where datname = $1", [datname]);
    if ((busy.rowCount ?? 0) > 0) continue;
    try {
      await root.query(`drop database ${datname}`);
      dropped.push(datname);
    } catch (err) {
      if ((err as { code?: string }).code !== "55006") throw err;
    }
  }
  return dropped;
}

async function databasesLike(
  root: pg.Client,
  prefix: string,
): Promise<{ datname: string; used: string | null }[]> {
  const r = await root.query<{ datname: string; used: string | null }>(
    "select datname, shobj_description(oid, 'pg_database') as used from pg_database where starts_with(datname, $1)",
    [prefix],
  );
  return r.rows;
}

/**
 * Copies the template. A copy is refused (55006) while another session is connected to the
 * template, which its `allow_connections false` should prevent; retried all the same. If the
 * template was dropped meanwhile (3D000), it is built again.
 */
async function createFromTemplate(root: pg.Client, name: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const tmpl = await templateDatabase();
    try {
      await root.query(`create database ${name} template ${tmpl}`);
      return;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "55006" && attempt < 100) {
        await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 30));
        continue;
      }
      if (code === "3D000" && attempt < 3) {
        if (template !== undefined && (await template) === tmpl) template = undefined;
        continue;
      }
      throw err;
    }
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

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { type Db, MIGRATIONS_FOLDER } from "../src/index.js";
import * as schema from "../src/schema.js";

export interface FreshPgliteOptions {
  /**
   * `false`: migrate this instance for real instead of cloning the migrated data dir (so does
   * every call when `LEVYRAIL_TEST_MIGRATE_EACH=1`).
   */
  readonly fromClone?: boolean;
}

export interface KeyFile {
  /** Relative to the migrations folder. */
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** Every file under `drizzle/**`, by path. */
export function migrationFiles(): KeyFile[] {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
    );
  return walk(MIGRATIONS_FOLDER).map((file) => ({
    path: relative(MIGRATIONS_FOLDER, file),
    bytes: readFileSync(file),
  }));
}

/**
 * The key of a migrated data dir: a hash of every migration file (path and bytes, length-prefixed,
 * in path order) and of the helper's own bytes, so a changed migration or helper never reuses a
 * stale dump.
 */
export function dumpKeyOf(files: readonly KeyFile[], helper: Uint8Array): string {
  const h = createHash("sha256");
  const part = (b: Uint8Array | string) => {
    const bytes = typeof b === "string" ? Buffer.from(b) : b;
    h.update(`${bytes.length}:`);
    h.update(bytes);
  };
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    part(f.path);
    part(f.bytes);
  }
  part(helper);
  return h.digest("hex");
}

let dumpKey: string | undefined;

/** `dumpKeyOf` drizzle/** and this helper, hashed once per module instance (about 61 MB). */
export function migratedDumpKey(): string {
  dumpKey ??= dumpKeyOf(migrationFiles(), readFileSync(fileURLToPath(import.meta.url)));
  return dumpKey;
}

/** How many PGlites this module instance has migrated for real (pglite-clone.test.ts reads it). */
export const pgliteMigrations = { count: 0 };

/** A new in-memory PGlite, every migration applied for real. */
async function migrated(): Promise<{ client: PGlite; db: Db }> {
  pgliteMigrations.count++;
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return { client, db };
}

const SETTLE_SEQUENCES = `DO $$ DECLARE s regclass; v bigint; called boolean; BEGIN
  FOR s IN SELECT oid::regclass FROM pg_class WHERE relkind = 'S' LOOP
    EXECUTE format('SELECT last_value, is_called FROM %s', s) INTO v, called;
    PERFORM setval(s, v, called);
  END LOOP; END $$`;

/**
 * The session settings a client may change that a real instance has set (PGlite starts a new data
 * dir, through initdb, with client_min_messages = debug3 on its command line; a loaded one with the
 * default, notice).
 */
const SESSION_SETTINGS = `select name, setting from pg_settings
  where source not in ('default', 'override') and context in ('user', 'superuser')`;

/** Sets on a clone each of those settings whose value differs there. */
const APPLY_SETTINGS = `select set_config(x.name, x.setting, false)
  from json_to_recordset($1::json) as x(name text, setting text)
  join pg_settings s using (name)
  where s.setting is distinct from x.setting`;

interface Dump {
  readonly dir: File | Blob;
  /** SESSION_SETTINGS of the migrated instance, as json. */
  readonly settings: string;
}

/** The migrated data dir of this module instance, by `migratedDumpKey()`. */
const dumps = new Map<string, Promise<Dump>>();

function migratedDump(): Promise<Dump> {
  const key = migratedDumpKey();
  let dump = dumps.get(key);
  if (dump === undefined) {
    dump = (async () => {
      const { client } = await migrated();
      try {
        const { rows } = await client.query(SESSION_SETTINGS);
        // a sequence's tuple on disk is ahead of what nextval gave (values logged in advance, as
        // after a restart); setval writes the exact state, so a clone's next value is the same
        await client.exec(SETTLE_SEQUENCES);
        return { dir: await client.dumpDataDir("none"), settings: JSON.stringify(rows) };
      } finally {
        await client.close();
      }
    })();
    // a failed migration is not cached: the next call tries again (and fails the same way)
    dump.catch(() => dumps.delete(key));
    dumps.set(key, dump);
  }
  return dump;
}

/**
 * Fresh in-memory Postgres (PGlite) with all migrations applied: by default its own clone of one
 * data dir migrated once per test file's module instance (vitest isolates each file), with the
 * migrated instance's session settings; `{ fromClone: false }` or `LEVYRAIL_TEST_MIGRATE_EACH=1`
 * migrates it for real.
 */
export async function freshPglite(
  options: FreshPgliteOptions = {},
): Promise<{ client: PGlite; db: Db }> {
  if (options.fromClone === false || process.env["LEVYRAIL_TEST_MIGRATE_EACH"] === "1")
    return migrated();
  const dump = await migratedDump();
  const client = new PGlite({ loadDataDir: dump.dir });
  await client.query(APPLY_SETTINGS, [dump.settings]);
  // the migrations ran PL/pgSQL, so a migrated instance has it loaded (its plpgsql.* settings
  // exist); a clone loads it on first use
  await client.exec("LOAD 'plpgsql'");
  const db = drizzle(client, { schema });
  return { client, db };
}

export const sha = (c: string): string => c.repeat(64).slice(0, 64);

export function first<T>(rows: readonly (T | undefined)[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("Expected at least one row");
  return row;
}

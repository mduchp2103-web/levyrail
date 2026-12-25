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

/**
 * The key of the migrated data dir: a hash of every file under `drizzle/**` (path and bytes) and
 * of this helper's own bytes, so a changed migration or helper never reuses a stale dump.
 */
export function migratedDumpKey(): string {
  const h = createHash("sha256");
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
      .sort();
  for (const file of walk(MIGRATIONS_FOLDER)) {
    h.update(`${relative(MIGRATIONS_FOLDER, file)}\0`);
    h.update(readFileSync(file));
    h.update("\0");
  }
  h.update(readFileSync(fileURLToPath(import.meta.url)));
  return h.digest("hex");
}

/** How many PGlites this worker process has migrated for real (pglite-clone.test.ts reads it). */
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

/** The migrated data dir of this worker process, by `migratedDumpKey()`. */
const dumps = new Map<string, Promise<File | Blob>>();

function migratedDump(): Promise<File | Blob> {
  const key = migratedDumpKey();
  let dump = dumps.get(key);
  if (dump === undefined) {
    dump = (async () => {
      const { client } = await migrated();
      try {
        // a sequence's tuple on disk is ahead of what nextval gave (values logged in advance, as
        // after a restart); setval writes the exact state, so a clone's next value is the same
        await client.exec(SETTLE_SEQUENCES);
        return await client.dumpDataDir("none");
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
 * data dir migrated once per worker process; `{ fromClone: false }` or
 * `LEVYRAIL_TEST_MIGRATE_EACH=1` migrates it for real.
 */
export async function freshPglite(
  options: FreshPgliteOptions = {},
): Promise<{ client: PGlite; db: Db }> {
  if (options.fromClone === false || process.env["LEVYRAIL_TEST_MIGRATE_EACH"] === "1")
    return migrated();
  const client = new PGlite({ loadDataDir: await migratedDump() });
  const db = drizzle(client, { schema });
  return { client, db };
}

export const sha = (c: string): string => c.repeat(64).slice(0, 64);

export function first<T>(rows: readonly (T | undefined)[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("Expected at least one row");
  return row;
}

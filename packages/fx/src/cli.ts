/**
 * pnpm --filter @levyrail/fx fx:fetch --source ECB|NBP --from YYYY-MM-DD --to YYYY-MM-DD
 *   [--pglite <dir>]   store in a local PGlite folder (migrated on open);
 *                      otherwise DATABASE_URL (an already-migrated Postgres) is used.
 */
import { PGlite } from "@electric-sql/pglite";
import { type Db, MIGRATIONS_FOLDER } from "@levyrail/db";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import pg from "pg";
import { assertIsoDate } from "./dates.js";
import { downloadRates } from "./download.js";
import { isFxSource } from "./rate.js";
import { storeRates } from "./store.js";

const args = process.argv.slice(2).filter((a) => a !== "--");
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

async function openDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  const dir = flag("pglite");
  if (dir !== undefined) {
    const client = new PGlite(dir);
    const db = drizzlePglite(client);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
    // fx only uses the query builder, never the relational API, so no schema is needed.
    return { db: db as unknown as Db, close: () => client.close() };
  }
  const url = process.env.DATABASE_URL;
  if (url === undefined) throw new Error("Set DATABASE_URL or pass --pglite <dir>");
  const pool = new pg.Pool({ connectionString: url });
  return { db: drizzlePg(pool) as unknown as Db, close: () => pool.end() };
}

async function main(): Promise<number> {
  const source = flag("source") ?? "";
  if (!isFxSource(source)) {
    console.error("Usage: fx:fetch --source ECB|NBP --from YYYY-MM-DD --to YYYY-MM-DD");
    return 2;
  }
  const from = assertIsoDate(flag("from") ?? "", "--from");
  const to = assertIsoDate(flag("to") ?? "", "--to");
  const rates = await downloadRates(source, from, to);
  const days = new Set(rates.map((r) => r.rateDate));
  const { db, close } = await openDb();
  try {
    const s = await storeRates(db, rates);
    console.log(
      `${source} ${from}..${to}: ${rates.length} rates on ${days.size} publication days ` +
        `(${[...days].sort().join(", ") || "none"})\n` +
        `  new: ${s.inserted}, duplicate: ${s.duplicates}, conflict: ${s.conflicts.length}`,
    );
    return s.conflicts.length > 0 ? 1 : 0;
  } finally {
    await close();
  }
}

process.exitCode = await main();

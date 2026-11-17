import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { type Db, MIGRATIONS_FOLDER } from "../src/index.js";
import * as schema from "../src/schema.js";

/** Fresh in-memory Postgres (PGlite) with all migrations applied. */
export async function freshPglite(): Promise<{ client: PGlite; db: Db }> {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  return { client, db };
}

export const sha = (c: string): string => c.repeat(64).slice(0, 64);

export function first<T>(rows: readonly (T | undefined)[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("Expected at least one row");
  return row;
}

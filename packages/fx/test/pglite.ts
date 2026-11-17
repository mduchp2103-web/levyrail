import { PGlite } from "@electric-sql/pglite";
import { type Db, MIGRATIONS_FOLDER } from "@levyrail/db";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

/** Fresh in-memory Postgres (PGlite) with all migrations applied. */
export async function freshDb(): Promise<{ client: PGlite; db: Db }> {
  const client = new PGlite();
  const db = drizzle(client);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  // fx only uses the query builder, never the relational API, so no schema is needed.
  return { client, db: db as unknown as Db };
}

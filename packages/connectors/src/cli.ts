import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "@levyrail/db";
import { ingestCsvFile } from "./run-csv.js";

// Usage: pnpm --filter @levyrail/connectors ingest:csv <file> --org <org_id>
// Connects with DATABASE_URL (a role subject to row-level security, e.g. levyrail_app).
async function main(argv: readonly string[]): Promise<number> {
  const args = argv.filter((a) => a !== "--");
  const orgAt = args.indexOf("--org");
  const orgId = orgAt >= 0 ? args[orgAt + 1] : undefined;
  const file = args.find((a, i) => !a.startsWith("--") && (orgAt < 0 || i !== orgAt + 1));
  const url = process.env.DATABASE_URL;
  if (file === undefined || orgId === undefined || url === undefined) {
    console.error("Usage: ingest:csv <file> --org <org_id>   (DATABASE_URL must be set)");
    return 2;
  }
  // pnpm --filter runs in the package folder; resolve the file from where the user ran it.
  const path = resolve(process.env.INIT_CWD ?? process.cwd(), file);
  const pool = new pg.Pool({ connectionString: url });
  try {
    const run = await ingestCsvFile(drizzle(pool, { schema }), orgId, path);
    (run.exitCode === 2 ? console.error : console.log)(run.report);
    return run.exitCode;
  } finally {
    await pool.end();
  }
}

process.exitCode = await main(process.argv.slice(2));

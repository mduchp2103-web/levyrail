import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import type { Db } from "@levyrail/db";
import * as schema from "@levyrail/db";
import { loadConfig } from "./config.js";
import { type CmsFactory, envCredentialResolver, siteCms } from "./credentials.js";
import { runLoop } from "./loop.js";

/**
 * Process entry. Refuses to start on a bad environment (ADR-001c §4) before touching the
 * database. The CMS client of a site comes from `cmsFactory`: the WordPress adapter is wired
 * here when #77 is merged; until then this entry cannot publish and says so.
 */
export async function main(
  env: Record<string, string | undefined> = process.env,
  cmsFactory?: CmsFactory,
): Promise<void> {
  const config = loadConfig(env);
  const url = env.DATABASE_URL;
  if (url === undefined || url === "") throw new Error("DATABASE_URL is required");
  if (cmsFactory === undefined)
    throw new Error("no CMS adapter wired yet (LEV-003b: wire @levyrail/cms-wordpress after #77)");
  const pool = new pg.Pool({ connectionString: url });
  const db = drizzle(pool, { schema }) as unknown as Db;
  const cms = siteCms(envCredentialResolver(env), cmsFactory);
  const stop = new AbortController();
  process.once("SIGTERM", () => {
    stop.abort();
  });
  process.once("SIGINT", () => {
    stop.abort();
  });
  try {
    await runLoop({ db, reader: cms, writer: cms, now: () => new Date() }, config, stop.signal);
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  main().catch((e: unknown) => {
    // Only the error's message: config and credential errors never carry a secret value.
    console.error(e instanceof Error ? `${e.name}: ${e.message}` : "worker failed");
    process.exit(1);
  });
}

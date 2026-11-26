import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import type { Db } from "@levyrail/db";
import * as schema from "@levyrail/db";
import { RuntimeEnvError } from "@levyrail/contracts";
import { ConfigError, loadConfig } from "./config.js";
import { type CmsFactory, CredentialError, envCredentialResolver, siteCms } from "./credentials.js";
import { runLoop } from "./loop.js";

/**
 * What the entry point prints when it stops: the message only for error types whose messages are
 * fixed and secret-free (configuration, environment, credential reference); otherwise a fixed
 * line (Codex review of #106).
 */
export function startupDiagnostic(e: unknown): string {
  if (e instanceof ConfigError || e instanceof RuntimeEnvError || e instanceof CredentialError)
    return `${e.name}: ${e.message}`;
  return "worker stopped: unexpected error (details withheld)";
}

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
  if (url === undefined || url === "") throw new ConfigError("DATABASE_URL is required");
  if (cmsFactory === undefined)
    throw new ConfigError("no CMS adapter wired yet (LEV-003d wires @levyrail/cms-wordpress)");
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
    await runLoop(
      {
        db,
        reader: cms,
        writer: cms,
        now: () => new Date(),
        // Two of the longest deadlines (read + write) plus 5 s.
        jobBudgetMs: 2 * config.cmsDeadlineMs + 5_000,
      },
      config,
      stop.signal,
    );
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  main().catch((e: unknown) => {
    console.error(startupDiagnostic(e));
    process.exit(1);
  });
}

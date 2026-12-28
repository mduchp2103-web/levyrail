// The owner's page, from the environment (ADR-005 §18 point 7): the owner's user id, the TOTP secret
// and the login of the totals role. All three set and right: the routes exist. Nothing set: nobody,
// no line. Anything else (a wrong value, a missing one): nobody, and one line that names the
// variable and never its value; the API still starts.
import pg from "pg";
import type { OwnerDeps } from "../routes/owner.js";
import { ownerConfig } from "./step-up.js";

/** The one function the page reads: no parameter, totals only, executable by its own role (C1). */
export const OWNER_TOTALS_SQL = "select public.owner_totals()::text as totals";

export interface OwnerPool {
  query(sql: string): Promise<{ readonly rows: ReadonlyArray<{ readonly totals?: unknown }> }>;
  on(event: "error", listener: (e: unknown) => void): unknown;
}

const NAMES = [
  "LEVYRAIL_OWNER_USER_ID",
  "LEVYRAIL_OWNER_TOTP_SECRET",
  "LEVYRAIL_OWNER_DATABASE_URL",
] as const;

export function ownerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  log: (line: string) => void,
  makePool: (url: string) => OwnerPool = (url) =>
    new pg.Pool({
      connectionString: url,
      // One connection: calls wait their turn for at most the budget, and a call ends in the
      // database after the same time. The route also shares one answer for a minute.
      max: 1,
      connectionTimeoutMillis: 3_000,
      statement_timeout: 3_000,
      lock_timeout: 3_000,
      idle_in_transaction_session_timeout: 5_000,
    }),
): OwnerDeps | undefined {
  const set = NAMES.filter((n) => (env[n] ?? "") !== "");
  if (set.length === 0) return undefined;
  const config = ownerConfig({
    ...(env.LEVYRAIL_OWNER_USER_ID === undefined
      ? {}
      : { LEVYRAIL_OWNER_USER_ID: env.LEVYRAIL_OWNER_USER_ID }),
    ...(env.LEVYRAIL_OWNER_TOTP_SECRET === undefined
      ? {}
      : { LEVYRAIL_OWNER_TOTP_SECRET: env.LEVYRAIL_OWNER_TOTP_SECRET }),
  });
  const url = env.LEVYRAIL_OWNER_DATABASE_URL;
  const wrong: string[] = [];
  if (config === null) wrong.push("LEVYRAIL_OWNER_USER_ID", "LEVYRAIL_OWNER_TOTP_SECRET");
  if (url === undefined || url === "") wrong.push("LEVYRAIL_OWNER_DATABASE_URL");
  if (config === null || url === undefined || url === "") {
    log(`owner page off: ${[...new Set(wrong)].join(", ")} not set or not right`);
    return undefined;
  }
  const pool = makePool(url);
  pool.on("error", () => {
    log("owner totals pool error");
  });
  // One call at a time: calls that arrive while one runs share its answer.
  let running: Promise<string> | undefined;
  const readTotals = (): Promise<string> => {
    running ??= pool
      .query(OWNER_TOTALS_SQL)
      .then((r) => {
        const totals = r.rows[0]?.totals;
        if (typeof totals !== "string") throw new Error("owner totals: no answer");
        return totals;
      })
      .finally(() => {
        running = undefined;
      });
    return running;
  };
  return {
    config,
    readTotals,
    logger: {
      info: (m) => {
        console.error(m);
      },
      error: (m) => {
        console.error(m);
      },
    },
  };
}

// The owner's page, from the environment (ADR-005 §18 point 7): the owner's user id, the TOTP secret
// and the login of the totals role. All three set and right: the routes exist. Nothing set: nobody,
// no line. Anything else (a wrong value, a missing one): nobody, and one line that names the
// variable and never its value; the API still starts.
import { createPinnedPool } from "@levyrail/db";
import type { OwnerDeps } from "../routes/owner.js";
import { urlUser } from "../auth/config.js";
import { ownerConfig } from "./step-up.js";

/** The one function the page reads: no parameter, totals only, executable by its own role (C1). */
export const OWNER_TOTALS_SQL = "select public.owner_totals()::text as totals";

/** A little over the statement limit of 3 s: the server ends a slow statement first. */
export const QUERY_TIMEOUT_MS = 3_500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface OwnerPool {
  query(sql: string): Promise<{ readonly rows: ReadonlyArray<{ readonly totals?: unknown }> }>;
  on(event: "error", listener: (e: unknown) => void): unknown;
}

const NAMES = [
  "LEVYRAIL_OWNER_USER_ID",
  "LEVYRAIL_OWNER_TOTP_SECRET",
  "LEVYRAIL_OWNER_DATABASE_URL",
] as const;

/** A URL that the pool can parse: an address with a user, never printed. */
function databaseUrlRight(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      (u.protocol === "postgres:" || u.protocol === "postgresql:") &&
      u.hostname !== "" &&
      u.username !== ""
    );
  } catch {
    return false;
  }
}

/** The logins of the other roles of the API's own environment: the owner's page never uses one of them. */
const OTHER_LOGINS = [
  "levyrail_runtime",
  "levyrail_auth_runtime",
  "levyrail_worker_runtime",
  // The database's own owner (render.yaml): the API does not carry its URL, but it can be pasted.
  "levyrail_owner",
] as const;
const OTHER_URLS = ["DATABASE_URL", "DATABASE_URL_AUTH", "MIGRATION_DATABASE_URL"] as const;

/** The login that `pg` would use for a URL (a `user` parameter wins over the userinfo), lower case. */
function userOf(url: string | undefined): string | undefined {
  if (url === undefined || url === "") return undefined;
  return urlUser(url)?.toLowerCase();
}

/**
 * True when the owner's URL names the same login as the runtime, the auth or the migration URL of this
 * environment, or one of the fixed runtime logins (ADR-005 §18: "never the runtime login"). The page
 * would then read with a role that can do more than call the one function. Compared by user, never
 * printed.
 */
function sameLoginAsAnother(
  env: Readonly<Record<string, string | undefined>>,
  url: string,
): boolean {
  const mine = userOf(url);
  // A login that cannot be read is refused: `pg` may still resolve it to one of the others.
  if (mine === undefined) return true;
  const others = [...OTHER_LOGINS, ...OTHER_URLS.map((n) => userOf(env[n]))];
  return others.some((u) => u !== undefined && u === mine);
}

export function ownerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  log: (line: string) => void,
  makePool: (url: string) => OwnerPool = (url) =>
    createPinnedPool({
      connectionString: url,
      // One connection: calls wait their turn for at most the budget, and a call ends in the
      // database after the same time. The route also shares one answer for a minute.
      max: 1,
      connectionTimeoutMillis: 3_000,
      statement_timeout: 3_000,
      lock_timeout: 3_000,
      idle_in_transaction_session_timeout: 5_000,
      // The client's own end of a call: a connection that stops answering (no reply from the server,
      // so its statement limit never runs) is given up after this, and the shared call is released.
      query_timeout: QUERY_TIMEOUT_MS,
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
  const url = env.LEVYRAIL_OWNER_DATABASE_URL ?? "";
  const wrong: string[] = [];
  if (!UUID.test(env.LEVYRAIL_OWNER_USER_ID ?? "")) wrong.push("LEVYRAIL_OWNER_USER_ID");
  // The secret alone: checked with an id that is right, so a wrong id is not blamed on it.
  const secretOnly = ownerConfig({
    LEVYRAIL_OWNER_USER_ID: "00000000-0000-4000-8000-000000000000",
    LEVYRAIL_OWNER_TOTP_SECRET: env.LEVYRAIL_OWNER_TOTP_SECRET ?? "",
  });
  if (secretOnly === null) wrong.push("LEVYRAIL_OWNER_TOTP_SECRET");
  if (!databaseUrlRight(url) || sameLoginAsAnother(env, url))
    wrong.push("LEVYRAIL_OWNER_DATABASE_URL");
  if (config === null || wrong.length > 0) {
    log(`owner page off: ${[...new Set(wrong)].join(", ")} not set or not right`);
    return undefined;
  }
  const pool = makePool(url);
  pool.on("error", () => {
    log("owner totals pool error");
  });
  // One call at a time: calls that arrive while one runs share its answer.
  let running: Promise<string> | undefined;
  const readTotals = async (): Promise<string> => {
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
    return await running;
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

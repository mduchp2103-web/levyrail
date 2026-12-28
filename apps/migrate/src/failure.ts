import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MigrateError, failureCode } from "./config.js";
import type { LocalMigration } from "./history.js";

/** A migration file of the build with its statements, as drizzle's `readMigrationFiles` gives it. */
export interface StatementsOf extends LocalMigration {
  readonly sql: readonly string[];
}

/** The names of the build's migration files, in journal order: `0167_account_holder`. */
export function migrationNames(folder: string): string[] {
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  return journal.entries.map((x) => x.tag);
}

/**
 * The file a failed statement is from, or null. Only files later than the newest recorded one are
 * looked at: the others were not run. A statement that several of them hold names the first; the text
 * says "at or after" then.
 */
export function failedMigration(
  e: unknown,
  local: readonly StatementsOf[],
  names: readonly string[],
  newestRecorded: number,
): { name: string; exact: boolean } | null {
  const query = e instanceof Error ? (e as { query?: unknown }).query : undefined;
  if (typeof query !== "string") return null;
  const held = local.flatMap((m, i) =>
    m.folderMillis > newestRecorded && m.sql.includes(query) ? [names[i] ?? ""] : [],
  );
  const [name] = held;
  return name === undefined || !/^[0-9]{4}_[a-z0-9_]{1,80}$/.test(name)
    ? null
    : { name, exact: held.length === 1 };
}

/**
 * What a failed run of the migrations says (F16-36): the file and the code, never the statement, a
 * value or the server's text. drizzle applies every pending file in one transaction, so a statement
 * that failed left the database as it was.
 */
export function migrationFailure(
  e: unknown,
  local: readonly StatementsOf[],
  names: readonly string[],
  newestRecorded: number,
): unknown {
  if (e instanceof MigrateError) return e;
  // drizzle undoes a failed run itself. When that fails too, the session is gone, and the error of
  // the `rollback` stands in the place of the first one. A cut at the very end may
  // have come after the server's commit, so the line does not say that nothing was applied.
  if (e instanceof Error && (e as { query?: unknown }).query === "rollback")
    return new MigrateError(
      `the connection was lost while the migrations ran (${failureCode(e) ?? "no code"}); all of this run's migrations were applied or none, and a new run is safe`,
      { cause: e },
    );
  const at = failedMigration(e, local, names, newestRecorded);
  const code = failureCode(e);
  if (at === null) return e;
  return new MigrateError(
    `a statement ${at.exact ? "of" : "at or after"} migration ${at.name} failed (${code ?? "no code"}); no migration of this run was applied`,
    { cause: e },
  );
}

/** Tries of the migrations in one run of the job, and the wait between two of them. */
export const TRIES = 3;
const PAUSE_MS = 5000;
export interface Retry {
  readonly pauseMs?: number;
  /** One line per try that found a busy table: the migration and the code. */
  readonly onBusy?: (line: string) => void;
}

/**
 * Runs the migrations again when another session was in the way (F16-33): a deadlock (`40P01`) or a
 * lock that stayed taken (`55P03`; some migrations ask without waiting and stop after ten seconds).
 * PostgreSQL has undone the whole run by then, so the next try starts where the first did, and the
 * pause gives the waiting requests room. Every other failure stops the job at once.
 */
export async function whileBusy(run: () => Promise<void>, retry: Retry): Promise<void> {
  for (let n = 1; ; n++) {
    try {
      await run();
      return;
    } catch (e) {
      const code = failureCode(e);
      if (n >= TRIES || (code !== "40P01" && code !== "55P03")) throw e;
      const what = e instanceof MigrateError ? e.message : `the migrations stopped (${code})`;
      retry.onBusy?.(`busy, trying again (${String(n + 1)} of ${String(TRIES)}): ${what}`);
      await new Promise((done) => setTimeout(done, retry.pauseMs ?? PAUSE_MS));
    }
  }
}

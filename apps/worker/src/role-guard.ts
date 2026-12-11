// The worker refuses a privileged database login (issue #514, spec LEV-005 §1.3, hard rule 2)
// and a login that is not the worker's (ADR-015 §2.4, issue #689).
import pg from "pg";
import {
  ROLE_REFUSED,
  ROLE_UNCHECKED,
  RoleGuardError,
  WORKER_ROLE_REQUIRED,
  assertRuntimeLogin,
  assertWorkerRole,
} from "@levyrail/db";
import type { RuntimeEnv } from "@levyrail/contracts";

export interface RoleWaitOptions {
  /** Pause between tries while the test cannot run (default 5 000 ms). */
  readonly retryMs?: number;
  /** Time for one answer (default 3 000 ms). */
  readonly timeoutMs?: number;
  readonly log?: (line: string) => void;
}

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

/**
 * The question on a connection of its own, opened for one answer and always destroyed: the
 * worker's pool is not touched before the login is known. Connecting and answering are bounded
 * by `timeoutMs`, so a database that accepts and never speaks leaves no connection waiting (a
 * pool without a connect timeout would collect one per try, and closing it would wait for them:
 * independent review of #514).
 */
export function oneShot(url: string, timeoutMs = 3_000): Pick<pg.Pool, "query"> {
  const query = async (text: string) => {
    const client = new pg.Client({
      connectionString: url,
      connectionTimeoutMillis: timeoutMs,
      query_timeout: timeoutMs,
    });
    // A connection error after the answer (or after the time is up) is already answered.
    client.on("error", () => undefined);
    try {
      await client.connect();
      return await client.query(text);
    } finally {
      // Not `end()`: it waits for a server that may never answer. The socket is closed now.
      (
        client as unknown as { connection: { stream: { destroy(): void } } }
      ).connection.stream.destroy();
    }
  };
  return { query: query as unknown as pg.Pool["query"] };
}

/**
 * Returns `true` once the pool's login was tested and is plain: only then may the worker claim a
 * job or write a heartbeat. A privileged login throws `RoleGuardError` (fixed message; the
 * process ends). While the test cannot run (database away, no answer in time) nothing is
 * claimed: it is tried again every `retryMs` until it can, or until `signal` aborts (`false`).
 * In `development` there is no test (local databases and the tests use a superuser).
 */
export async function awaitRuntimeLogin(
  pool: Pick<pg.Pool, "query">,
  env: RuntimeEnv,
  signal: AbortSignal,
  options: RoleWaitOptions = {},
): Promise<boolean> {
  if (env === "development") return true;
  return untilAnswered(
    () => assertRuntimeLogin(pool, options.timeoutMs ?? 3_000),
    ROLE_REFUSED,
    signal,
    options,
  );
}

/**
 * Returns `true` once the pool's role in effect was tested and is `levyrail_worker` or inherits
 * from it (ADR-015 §2.4): only then may the worker claim a job or write a heartbeat. Any other
 * role throws `RoleGuardError` with `WORKER_ROLE_REQUIRED` (fixed message; the process ends): a
 * worker on the API's login would read every verify job again on each lease and record nothing.
 * Fails closed: only the explicit answer "is a member" passes. While the question cannot be
 * answered (database away, no answer in time, no row) nothing is claimed: it is asked again
 * every `retryMs` until it can, or until `signal` aborts (`false`). In `development` there is no
 * test (local databases and the tests use the owner, which may call `record_verification`); the
 * bypass reads nothing but `env`.
 */
export async function awaitWorkerRole(
  pool: Pick<pg.Pool, "query">,
  env: RuntimeEnv,
  signal: AbortSignal,
  options: RoleWaitOptions = {},
): Promise<boolean> {
  if (env === "development") return true;
  return untilAnswered(
    () => assertWorkerRole(pool, options.timeoutMs ?? 3_000),
    WORKER_ROLE_REQUIRED,
    signal,
    options,
  );
}

/**
 * Asks until there is an answer: `true` when it passes (and the worker was not stopped
 * meanwhile), a `RoleGuardError` with `refusal` is thrown on, anything else is asked again after
 * `retryMs`, said once in a fixed line (a database that never answers is otherwise silent).
 * `false` once stopped.
 */
async function untilAnswered(
  ask: () => Promise<unknown>,
  refusal: string,
  signal: AbortSignal,
  options: RoleWaitOptions,
): Promise<boolean> {
  let said = false;
  while (!signal.aborted) {
    try {
      await ask();
      // Stopped while the answer was on its way: nothing starts.
      return !signal.aborted;
    } catch (e) {
      if (e instanceof RoleGuardError && e.message === refusal) throw e;
      if (!said)
        (options.log ?? console.error)(`${ROLE_UNCHECKED}: no job is claimed until it can`);
      said = true;
      await pause(options.retryMs ?? 5_000, signal);
    }
  }
  return false;
}

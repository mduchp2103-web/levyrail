// The worker refuses a privileged database login (issue #514, spec LEV-005 §1.3, hard rule 2).
import type pg from "pg";
import { ROLE_REFUSED, ROLE_UNCHECKED, RoleGuardError, assertRuntimeLogin } from "@levyrail/db";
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
  let said = false;
  while (!signal.aborted) {
    try {
      await assertRuntimeLogin(pool, options.timeoutMs ?? 3_000);
      return true;
    } catch (e) {
      if (e instanceof RoleGuardError && e.message === ROLE_REFUSED) throw e;
      // Said once, in a fixed line: a database that never answers is otherwise silent.
      if (!said)
        (options.log ?? console.error)(`${ROLE_UNCHECKED}: no job is claimed until it can`);
      said = true;
      await pause(options.retryMs ?? 5_000, signal);
    }
  }
  return false;
}

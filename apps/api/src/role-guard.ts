// Start-up refusal on a privileged database login (issue #514, spec LEV-005 §1.3, hard rule 2).
//
// `DATABASE_URL` is typed by hand on Render. The owner's "Internal Database URL" would make the
// API the table owner, and row-level security does not apply to an owner or a superuser. The
// check reads the catalogs (readable by any role) for the login and the current role, before any
// route exists. It never names the host, the user, the password or the URL: the messages are fixed.
import type pg from "pg";
// One copy of the catalog test (issue #619): the worker and the API ask the same question, so a
// test added there (#622, #674) holds here without a second edit.
import {
  assertNotWorkerRole,
  assertRuntimeLogin,
  ROLE_REFUSED,
  ROLE_UNCHECKED,
  RoleGuardError,
  WORKER_ROLE_REFUSED,
} from "@levyrail/db";

export {
  assertNotWorkerRole,
  assertRuntimeLogin,
  ROLE_REFUSED,
  ROLE_UNCHECKED,
  RoleGuardError,
  WORKER_ROLE_REFUSED,
};

/** `refused` carries the fixed message that says why (ADR-015 §2.4: the API is not the worker). */
type Outcome = "ok" | "unchecked" | { readonly refused: string };

/**
 * Asks every pool; a refusal beats an unchecked pool, and an unchecked one beats ok. Each pool
 * must be a plain runtime login (spec LEV-005 §1.3) and must not be, or become, the worker's role
 * (ADR-015 §2.4): the worker alone may write verification results.
 */
async function checkAll(
  pools: readonly Pick<pg.Pool, "query">[],
  timeoutMs: number,
): Promise<Outcome> {
  let outcome: Outcome = "ok";
  for (const pool of pools) {
    try {
      await assertRuntimeLogin(pool, timeoutMs);
      await assertNotWorkerRole(pool, timeoutMs);
    } catch (e) {
      if (e instanceof RoleGuardError && e.message === ROLE_REFUSED)
        return { refused: ROLE_REFUSED };
      if (e instanceof RoleGuardError && e.message === WORKER_ROLE_REFUSED)
        return { refused: WORKER_ROLE_REFUSED };
      outcome = "unchecked";
    }
  }
  return outcome;
}

export interface RoleGate {
  /** True once every login was checked and plain; read on every request. */
  open(): boolean;
  /** Ends the retries (the process is closing). */
  stop(): void;
}

export interface RoleGateOptions {
  /** Pause between retries when the check cannot run (default 5 000 ms). */
  readonly retryMs?: number;
  /** Time for one pool's answer (default 3 000 ms). */
  readonly timeoutMs?: number;
  readonly log: (line: string) => void;
  /** A retry found a privileged login: the process must end (spec LEV-005 §1.3). */
  readonly onRefused: () => void;
}

/**
 * The start-up check as a gate (spec LEV-005 §1.3). A privileged login at start throws; a check
 * that cannot run (database away) returns a closed gate and retries until it can, so liveness
 * stays up while nothing is served on a login nobody has checked.
 */
export async function startRoleGate(
  pools: readonly Pick<pg.Pool, "query">[],
  options: RoleGateOptions,
): Promise<RoleGate> {
  const timeoutMs = options.timeoutMs ?? 3_000;
  const first = await checkAll(pools, timeoutMs);
  if (typeof first === "object") throw new RoleGuardError(first.refused);
  let open = first === "ok";
  // Said once, in a fixed line: a database that answers but always fails the query is otherwise silent.
  if (!open) options.log(`${ROLE_UNCHECKED}: /v1 and /public stay closed until it can`);
  let timer: ReturnType<typeof setInterval> | undefined;
  let busy = false;
  const stop = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  if (!open) {
    timer = setInterval(() => {
      if (busy) return;
      busy = true;
      void checkAll(pools, timeoutMs)
        .then((outcome) => {
          if (outcome === "unchecked" || timer === undefined) return;
          stop();
          if (outcome === "ok") open = true;
          else {
            options.log(outcome.refused);
            options.onRefused();
          }
        })
        .finally(() => {
          busy = false;
        });
    }, options.retryMs ?? 5_000);
    timer.unref();
  }
  return { open: () => open, stop };
}

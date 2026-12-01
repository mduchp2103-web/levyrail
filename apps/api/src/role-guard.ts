// Start-up refusal on a privileged database login (issue #514, spec LEV-005 §1.3, hard rule 2).
//
// `DATABASE_URL` is typed by hand on Render. The owner's "Internal Database URL" would make the
// API the table owner, and row-level security does not apply to an owner or a superuser. The
// check reads the catalogs (readable by any role) for the login and the current role, before any
// route exists. It never names the host, the user, the password or the URL: the messages are fixed.
import type pg from "pg";

/** A catalog test said the login is too powerful. */
export const ROLE_REFUSED =
  "database role check failed: DATABASE_URL must be the runtime login (not a superuser, not BYPASSRLS, not the table owner or a member of it or of a privileged role)";
/** The check itself could not run: fail closed (nothing is known about the login). */
export const ROLE_UNCHECKED = "database role check could not run";

export class RoleGuardError extends Error {
  override readonly name = "RoleGuardError";
}

/**
 * Both the login (`session_user`) and the role in effect (`current_user`) must be plain. A role in
 * effect other than the login is one the login is a member of (or a superuser), so the login's
 * own membership tests already imply the second row; it stays as defence in depth.
 */
const QUERY = `
select r.rolsuper as super, r.rolbypassrls as bypass,
       exists (select 1 from pg_class t
                where t.relnamespace = 'public'::regnamespace
                  and pg_has_role(r.oid, t.relowner, 'MEMBER')) as owner_member,
       -- a member can SET ROLE into a role it does not inherit from (INHERIT or not)
       exists (select 1 from pg_roles p
                where pg_has_role(r.oid, p.oid, 'MEMBER') and (p.rolsuper or p.rolbypassrls))
         as privileged_member
  from pg_roles r
 where r.rolname in (session_user::text, current_user::text)`;

/** `unknown`: a value that is not a plain boolean must not pass as `false`. */
interface Row {
  super: unknown;
  bypass: unknown;
  owner_member: unknown;
  privileged_member: unknown;
}

/**
 * Throws `RoleGuardError` (fixed message) when the pool's login is a superuser, has BYPASSRLS, or
 * owns or is a member of the owner of a table of schema `public`; also when the check cannot be
 * answered within `timeoutMs`. Opens (and keeps) at most the pool's first connection.
 */
export async function assertRuntimeLogin(
  pool: Pick<pg.Pool, "query">,
  timeoutMs = 3_000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => {
      resolve("late");
    }, timeoutMs);
  });
  let rows: Row[];
  try {
    const answer = await Promise.race([pool.query<Row>(QUERY), late]);
    // The error object may carry a connection detail: it is never attached or printed.
    if (answer === "late") throw new RoleGuardError(ROLE_UNCHECKED);
    rows = answer.rows;
  } catch {
    throw new RoleGuardError(ROLE_UNCHECKED);
  } finally {
    clearTimeout(timer);
  }
  // At least the login's own row must come back, or nothing was checked.
  if (rows.length === 0) throw new RoleGuardError(ROLE_UNCHECKED);
  // Only a plain `false` in every column passes: a null or anything else is refused.
  if (
    !rows.every(
      (r) =>
        r.super === false &&
        r.bypass === false &&
        r.owner_member === false &&
        r.privileged_member === false,
    )
  )
    throw new RoleGuardError(ROLE_REFUSED);
}

type Outcome = "ok" | "refused" | "unchecked";

/** Asks every pool; a refusal beats an unchecked pool, and an unchecked one beats ok. */
async function checkAll(
  pools: readonly Pick<pg.Pool, "query">[],
  timeoutMs: number,
): Promise<Outcome> {
  let outcome: Outcome = "ok";
  for (const pool of pools) {
    try {
      await assertRuntimeLogin(pool, timeoutMs);
    } catch (e) {
      if (e instanceof RoleGuardError && e.message === ROLE_REFUSED) return "refused";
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
  if (first === "refused") throw new RoleGuardError(ROLE_REFUSED);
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
            options.log(ROLE_REFUSED);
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

// The start-up test of a runtime database login (issue #514, spec LEV-005 §1.3, hard rule 2).
//
// `DATABASE_URL` is typed by hand on the host. The owner's URL would make a process the table
// owner, and row-level security does not apply to an owner or a superuser. The test reads the
// catalogs (readable by any role) for the login and the role in effect. Its messages are fixed:
// no host, user name, password or URL is ever in them.
//
// The same tests as `apps/api/src/role-guard.ts` (#551); the worker uses this copy, and the API
// may move to it (the two must not drift: `test/role-guard.pg.test.ts` names every case).
import type pg from "pg";

/** A catalog test said the login is too powerful. */
export const ROLE_REFUSED =
  "database role check failed: DATABASE_URL must be the runtime login (not a superuser, not BYPASSRLS, not the table owner or a member of it or of a privileged role)";
/** The test itself could not run: fail closed (nothing is known about the login). */
export const ROLE_UNCHECKED = "database role check could not run";

export class RoleGuardError extends Error {
  override readonly name = "RoleGuardError";
}

// Both the login (`session_user`) and the role in effect (`current_user`, which a URL can set
// with `options=-c role=`) must be plain.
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
 * Throws `RoleGuardError` with `ROLE_REFUSED` when the pool's login (or the role in effect) is a
 * superuser, has BYPASSRLS, owns or is a member of the owner of a table of schema `public`, or
 * is a member of a superuser or BYPASSRLS role; with `ROLE_UNCHECKED` when the question cannot
 * be answered within `timeoutMs`. Opens (and keeps) at most the pool's first connection.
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
    const asked = pool.query<Row>(QUERY);
    // A query that loses the race may still fail later: that failure is already answered.
    asked.catch(() => undefined);
    const answer = await Promise.race([asked, late]);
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

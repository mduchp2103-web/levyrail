// The start-up test of a runtime database login (issue #514, spec LEV-005 §1.3, hard rule 2).
//
// `DATABASE_URL` is typed by hand on the host. The owner's URL would make a process the table
// owner, and row-level security does not apply to an owner or a superuser. The test reads the
// catalogs (readable by any role) for the login and the role in effect. Its messages are fixed:
// no host, user name, password or URL is ever in them.
//
// The same tests as `apps/api/src/role-guard.ts` (#551); the worker uses this copy, and the API
// moves to it in a follow-up of its owner (C2), so that there is one copy.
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
                  and pg_has_role(r.oid, t.relowner, 'MEMBER'))
       -- the owner of a function of schema public can replace it: the row-level-security
       -- policies call SECURITY DEFINER functions such as app_org_visible()
       or exists (select 1 from pg_proc f
                   where f.pronamespace = 'public'::regnamespace
                     and pg_has_role(r.oid, f.proowner, 'MEMBER'))
       -- the owner of schema public or of this database can drop and re-create any table of it
       -- without owning one (#622); pg_has_role sees the implicit member of pg_database_owner
       or exists (select 1 from pg_namespace n
                   where n.nspname = 'public' and pg_has_role(r.oid, n.nspowner, 'MEMBER'))
       or exists (select 1 from pg_database d
                   where d.datname = current_database() and pg_has_role(r.oid, d.datdba, 'MEMBER'))
         as owner_member,
       -- a member can SET ROLE into a role it does not inherit from (INHERIT or not)
       exists (select 1 from pg_roles p
                where pg_has_role(r.oid, p.oid, 'MEMBER')
                  and (p.rolsuper or p.rolbypassrls
                       -- COPY ... PROGRAM and server files: the operating system user of the server
                       or p.rolname in ('pg_execute_server_program', 'pg_write_server_files',
                                        'pg_read_server_files')))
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
 * superuser, has BYPASSRLS, owns or is a member of the owner of a table of schema `public`, of a
 * function of it, of schema `public` itself or of the database (one column, `owner_member`), or
 * is a member of a superuser or BYPASSRLS role or of a server-program or server-file role; with `ROLE_UNCHECKED` when the question cannot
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

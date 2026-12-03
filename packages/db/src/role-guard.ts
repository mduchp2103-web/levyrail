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
  "database role check failed: DATABASE_URL must be the runtime login (not a superuser, not BYPASSRLS, not an owner of schema public, its tables or functions, or of the database, not with CREATE on schema public or the database, not a member of such a role, of a privileged role or of both runtime roles)";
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
       -- CREATE on schema public or on this database (#674): it can add a table or a function
       -- that a SECURITY DEFINER function's search_path, or an operator, then finds; the runtime
       -- login creates nothing
       -- asked of every role it is a member of: a NOINHERIT member can SET ROLE into the group
       or exists (select 1 from pg_roles p
                   where pg_has_role(r.oid, p.oid, 'MEMBER')
                     and (has_schema_privilege(p.oid, 'public', 'CREATE')
                          or has_database_privilege(p.oid, current_database(), 'CREATE')))
         as owner_member,
       -- a member can SET ROLE into a role it does not inherit from (INHERIT or not)
       exists (select 1 from pg_roles p
                where pg_has_role(r.oid, p.oid, 'MEMBER')
                  and (p.rolsuper or p.rolbypassrls
                       -- #674: CREATEROLE can make a role and grant itself others; REPLICATION
                       -- reads every row from the WAL. A role is a member of itself, so this
                       -- also refuses the login's own attribute.
                       or p.rolcreaterole or p.rolreplication
                       -- COPY ... PROGRAM and server files: the operating system user of the
                       -- server;
                       -- pg_read/write_all_data: every table (#674)
                       or p.rolname in ('pg_execute_server_program', 'pg_write_server_files',
                                        'pg_read_server_files', 'pg_read_all_data',
                                        'pg_write_all_data')))
       -- one login for both pools (ADR-005a §2.4): the sign-in functions and the tenant tables
       -- must never be reachable from the same connection (#674)
       or (exists (select 1 from pg_roles a
                    where a.rolname = 'levyrail_auth' and pg_has_role(r.oid, a.oid, 'MEMBER'))
           and exists (select 1 from pg_roles a
                        where a.rolname = 'levyrail_app' and pg_has_role(r.oid, a.oid, 'MEMBER')))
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
 * Throws `RoleGuardError` with `ROLE_REFUSED` when the pool's login (or the role in effect):
 * - is a superuser or has BYPASSRLS;
 * - owns, or is a member of the owner of, a table or a function of schema `public`, the schema
 *   itself or the database, or has CREATE on the schema or the database (`owner_member`);
 * - has, or is a member of a role that has, SUPERUSER, BYPASSRLS, CREATEROLE or REPLICATION; is
 *   a member of a server-program, server-file or read/write-all-data role; or is a member of
 *   both `levyrail_auth` and `levyrail_app` (`privileged_member`).
 *
 * Throws with `ROLE_UNCHECKED` when the question cannot be answered within `timeoutMs`. Opens
 * (and keeps) at most the pool's first connection.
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

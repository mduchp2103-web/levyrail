/**
 * Every function or procedure of a user schema that the role `levyrail_auth` may execute, as
 * `schema.name(argument types)`, sorted.
 *
 * The auth role has no privilege on any table, view or sequence (ADR-005a): these functions are
 * its whole reach into the data. A test compares this list with the database after all
 * migrations, so a migration that gives the role one more function fails until the list, and
 * its reviewer, say so. The migration job reads the list to refuse a release whose database
 * disagrees.
 */
export const AUTH_ROLE_FUNCTIONS: readonly string[] = Object.freeze([
  "public.add_client_org(uuid, text, text, integer, text, numeric, text, text)",
  "public.create_magic_link(text, text, text, interval, integer)",
  "public.create_magic_link(text, text, text, interval, integer, bytea)",
  "public.oauth_begin_login(text, text, text, interval)",
  "public.oauth_complete_login(text, text, text, text, text, text, text, interval)",
  "public.oauth_login_flow_live(text, text)",
  "public.second_step_confirm_ticket(uuid, text, text, bytea, bigint, bytea[], text, text, text, interval)",
  "public.second_step_finish(uuid, text, text, bigint, integer, text, text, interval)",
  "public.second_step_setup_person(text, text)",
  "public.second_step_setup_ticket(text, text, bytea, text)",
  "public.second_step_try(text, text, text, text)",
  "public.sign_in_first_step(text, text, text, interval, integer, numeric, text, text, text, text)",
  "public.sign_in_with_magic_link(text, text, text, interval, integer, numeric, text, text)",
  "public.switch_session_client(uuid, text, uuid, text, text)",
  "public.two_step_begin(uuid, text, bytea, text, bigint, integer)",
  "public.two_step_code_try(uuid, text, text)",
  "public.two_step_confirm(uuid, text, text, bytea, bigint, bytea[], text)",
  "public.two_step_disable(uuid, text, bigint, integer)",
  "public.two_step_new_recovery_codes(uuid, text, bigint, integer, bytea[], text)",
  "public.two_step_set_required(uuid, text, boolean, bigint, integer)",
  "public.two_step_status(uuid, text)",
  "public.verify_sign_in_code(text, bytea, text, text, text, interval, integer, numeric, text)",
  "public.verify_sign_in_code_first_step(text, bytea, text, text, text, interval, integer, numeric, text, text, text)",
]);

/**
 * The query whose result must equal `AUTH_ROLE_FUNCTIONS` (one column, `sig`). It lists, in
 * every schema that is not PostgreSQL's own:
 *   - every SECURITY DEFINER function or procedure the role may execute, whether by a grant to
 *     it, through PUBLIC or through a role it is a member of;
 *   - every function or procedure with an explicit grant to the role, whatever its kind.
 * The signature is built from the catalog, so it does not depend on the caller's `search_path`.
 * Trigger functions are left out: they cannot be called. Not covered here, by design: functions
 * of PostgreSQL itself (the role must be a member of no role; the test checks that).
 */
export const AUTH_ROLE_FUNCTIONS_SQL = `select n.nspname || '.' || p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')' as sig
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\\_%'
    and p.prokind in ('f', 'p') and p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype
    and ((p.prosecdef and pg_catalog.has_function_privilege('levyrail_auth', p.oid, 'EXECUTE'))
      or exists (select 1 from pg_catalog.aclexplode(p.proacl) a
                 join pg_catalog.pg_roles r on r.oid = a.grantee
                 where r.rolname = 'levyrail_auth'))
  order by 1`;

/**
 * Every table, view, materialised view, foreign table or sequence of a user schema on which the
 * role `levyrail_auth` holds any privilege, by any path, down to a single column (one column,
 * `rel`). Must return no row (ADR-005a).
 */
export const AUTH_ROLE_RELATIONS_SQL = `select n.nspname || '.' || c.relname as rel
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\\_%'
    and ((c.relkind in ('r', 'p', 'v', 'm', 'f')
          and (pg_catalog.has_table_privilege('levyrail_auth', c.oid,
                 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
            or pg_catalog.has_any_column_privilege('levyrail_auth', c.oid,
                 'SELECT, INSERT, UPDATE, REFERENCES')))
      or (c.relkind = 'S'
          and pg_catalog.has_sequence_privilege('levyrail_auth', c.oid, 'USAGE, SELECT, UPDATE')))
  order by 1`;

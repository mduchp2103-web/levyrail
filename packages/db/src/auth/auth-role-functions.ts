/**
 * Every SECURITY DEFINER function of schema `public` that the role `levyrail_auth` may execute,
 * as PostgreSQL prints its signature (`oid::regprocedure::text`), sorted.
 *
 * The auth role has no table privilege at all (ADR-005a): these functions are its whole reach.
 * A test compares this list with the database after all migrations, so a migration that grants
 * the role one more function fails until the list, and its reviewer, say so. The migration job
 * reads the list to refuse a release whose database disagrees.
 */
export const AUTH_ROLE_FUNCTIONS: readonly string[] = Object.freeze([
  "consume_magic_link(text)",
  "create_magic_link(text,text,text,interval,integer)",
]);

/** The same list with the schema, as `to_regprocedure` takes it (`public.name(args)`). */
export const AUTH_ROLE_FUNCTIONS_QUALIFIED: readonly string[] = Object.freeze(
  AUTH_ROLE_FUNCTIONS.map((sig) => `public.${sig}`),
);

/** The query whose result must equal `AUTH_ROLE_FUNCTIONS` (one column, `sig`). */
export const AUTH_ROLE_FUNCTIONS_SQL = `select p.oid::regprocedure::text as sig from pg_proc p
  where p.pronamespace = 'public'::regnamespace and p.prosecdef
    and p.prorettype <> 'trigger'::regtype
    and has_function_privilege('levyrail_auth', p.oid, 'EXECUTE') order by 1`;

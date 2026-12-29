import { AUTH_ROLE_FUNCTIONS } from "@levyrail/db";
import type pg from "pg";
import { APP_ROLE, AUTH_ROLE, MigrateError, OWNER_READ_ROLE } from "./config.js";

/*
 * ADR-005a §2.1, §2.5 and §6 test 3: the REVIEWED list of sign-in functions is AUTH_ROLE_FUNCTIONS
 * of `@levyrail/db`, the one list that `packages/db` compares with the database in its own test
 * (#368, C1 owns it). Only `levyrail_auth` may execute them. A new sign-in function (a later slice
 * of #191) is added to that list by the PR that adds the migration; this job refuses a release in
 * which a listed function is missing, so a list that is out of date cannot pass quietly.
 */

export interface PrivilegeRoles {
  readonly runtimeRole: string;
  /** The auth pool's login role; absent when the job was not given one (the group is still checked). */
  readonly authRuntimeRole?: string | undefined;
  /**
   * ADR-015: `levyrail_worker` and the worker's login, when the group exists. They take the place
   * of the runtime roles here: no sign-in function, no CREATE, no grant option.
   */
  readonly workerRoles?: readonly string[] | undefined;
  /**
   * ADR-005 §18: `levyrail_owner_read` and the owner page's login. They execute `owner_totals()` and
   * hold nothing else; no other role here executes it.
   */
  readonly ownerReadRoles?: readonly string[] | undefined;
}

/** ADR-005 §18: the one function of the owner's page. */
const OWNER_READ_FUNCTION = "public.owner_totals()";

/**
 * ADR-022 §2.7: the functions of the public routes. The API's login calls them without a user
 * session, so `levyrail_app` (the group the login sets its role to) must be able to EXECUTE them, and PUBLIC must
 * not. The PR of a new such function adds its signature here (ADR-022 PR 2c adds
 * `public.public_metrics()`); a listed function that disappears or loses SECURITY DEFINER is a finding, but a new function that is not listed is not seen, so the PR that adds one must add it here.
 */
const RUNTIME_EXECUTE_FUNCTIONS: readonly string[] = [
  "public.reserve_plan(text,text,integer,boolean,text)",
];

/** A report longer than this is cut: the first findings are enough to act on. */
const MAX_FINDINGS = 20;

/** `schema.name(argument types)` of a function, whatever the search_path (`p` joined to `n`). */
const functionName = "n.nspname || '.' || p.proname || '(' || oidvectortypes(p.proargtypes) || ')'";
const isUserSchema = "n.nspname !~ '^pg_' and n.nspname <> 'information_schema'";
const TABLE_PRIVILEGES = "SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER";
const COLUMN_PRIVILEGES = "SELECT, INSERT, UPDATE, REFERENCES";
const SEQUENCE_PRIVILEGES = "USAGE, SELECT, UPDATE";

/**
 * ADR-005a §2.2 and §2.5, ADR-003 check 1: what each session role may do, checked on every
 * release (with or without an auth login configured; migration 0027 always creates the group).
 *
 * - `levyrail_auth`, and its login, execute the reviewed sign-in functions and nothing else: no
 *   other SECURITY DEFINER function, no privilege on any table, view, sequence or column
 *   (PUBLIC included), no CREATE.
 * - `levyrail_app`, and the runtime login, may execute none of the sign-in functions and may not
 *   CREATE.
 * - Nobody holds a privilege WITH GRANT OPTION (a grantable EXECUTE would let an injected auth
 *   session hand the sign-in functions to `levyrail_app`).
 *
 * The login roles are NOINHERIT (checked before this runs), so `has_*_privilege(login)` sees the
 * login's own grants and PUBLIC, and the group is checked on its own: together they are what the
 * session can use after `SET ROLE`. Each finding is a fixed message naming a role and an object,
 * never a value. Limits (recorded in #286): a SECURITY DEFINER wrapper owned by the owner that
 * calls a sign-in function, and members of the groups other than the configured login, are seen
 * by the release-check script, not here.
 */
export async function checkPrivileges(c: pg.ClientBase, roles: PrivilegeRoles): Promise<void> {
  const authRoles = [
    AUTH_ROLE,
    ...(roles.authRuntimeRole === undefined ? [] : [roles.authRuntimeRole]),
  ];
  const appRoles = [APP_ROLE, roles.runtimeRole, ...(roles.workerRoles ?? [])];
  const ownerReadRoles = roles.ownerReadRoles ?? [];
  const everyRole = [...authRoles, ...appRoles, ...ownerReadRoles];
  const findings: string[] = [];

  const version = Number(
    (await c.query<{ v: string }>("select current_setting('server_version_num') as v")).rows[0]?.v,
  );
  const tablePrivileges = version >= 170000 ? `${TABLE_PRIVILEGES}, MAINTAIN` : TABLE_PRIVILEGES;

  // 1. the reviewed sign-in functions, both halves (F1): to_regprocedure, not an ACL walk, so a
  //    function recreated with a NULL ACL (= PUBLIC EXECUTE) cannot hide.
  const listed: string[] = [];
  for (const sig of AUTH_ROLE_FUNCTIONS) {
    const f = await c.query<{ oid: string | null }>(
      "select to_regprocedure($1)::oid::text as oid",
      [sig],
    );
    const oid = f.rows[0]?.oid;
    if (oid === null || oid === undefined) {
      findings.push(
        `sign-in function ${sig} does not exist (dropped, or AUTH_ROLE_FUNCTIONS of @levyrail/db is out of date)`,
      );
      continue;
    }
    listed.push(oid);
    const can = await c.query<{ role: string; ok: boolean }>(
      "select r as role, has_function_privilege(r, $2::oid, 'EXECUTE') as ok from unnest($1::text[]) r",
      [[AUTH_ROLE, ...appRoles], oid],
    );
    for (const { role, ok } of can.rows) {
      if (role === AUTH_ROLE && !ok)
        findings.push(`${role} cannot execute sign-in function ${sig}`);
      if (role !== AUTH_ROLE && ok)
        findings.push(
          `${role} can execute sign-in function ${sig} (ADR-005a §2.2: only ${AUTH_ROLE}; look for a grant to PUBLIC or to the role itself)`,
        );
    }
  }

  // 1b. the owner page's function: its group runs it, and nobody else but its owner. The ACL is read,
  //     so a role that this job does not know is found too; a NULL ACL is PUBLIC.
  const totals = (
    await c.query<{ oid: string | null }>("select to_regprocedure($1)::oid::text as oid", [
      OWNER_READ_FUNCTION,
    ])
  ).rows[0]?.oid;
  if (ownerReadRoles.length > 0) {
    if (totals === null || totals === undefined)
      findings.push(`function ${OWNER_READ_FUNCTION} does not exist`);
    else {
      const grantees = await c.query<{ role: string }>(
        `select coalesce(r.rolname::text, 'PUBLIC') as role
           from pg_proc p cross join aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
           left join pg_roles r on r.oid = a.grantee
          where p.oid = $1::oid and a.grantee <> p.proowner order by 1`,
        [totals],
      );
      const names = grantees.rows.map((x) => x.role);
      if (!names.includes(OWNER_READ_ROLE))
        findings.push(`${OWNER_READ_ROLE} cannot execute ${OWNER_READ_FUNCTION}`);
      for (const role of new Set(names))
        if (role !== OWNER_READ_ROLE)
          findings.push(
            `${role} can execute ${OWNER_READ_FUNCTION} (ADR-005 §18: only ${OWNER_READ_ROLE})`,
          );
    }
  }

  // 2. every other function the auth roles can run: SECURITY DEFINER ones (any way, PUBLIC
  //    included) and any routine with an explicit grant, an aggregate too (its state function may
  //    be SECURITY DEFINER; F1 and the review of 3c).
  const others = await c.query<{ role: string; sig: string }>(
    `select r.rolname::text as role, ${functionName} as sig
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       cross join pg_roles r
      where r.rolname = any($1::text[]) and ${isUserSchema}
        and p.oid <> all(case when r.rolname = any($3::text[]) then $4::oid[] else $2::oid[] end)
        and ((p.prokind in ('f', 'p') and p.prosecdef and p.prorettype <> 'trigger'::regtype
              and has_function_privilege(r.oid, p.oid, 'EXECUTE'))
          or exists (select 1 from aclexplode(p.proacl) a
                      where a.grantee = r.oid and a.privilege_type = 'EXECUTE'))
      order by 1, 2`,
    [
      [...authRoles, ...ownerReadRoles],
      listed,
      ownerReadRoles,
      totals === null || totals === undefined ? [] : [totals],
    ],
  );
  for (const { role, sig } of others.rows)
    findings.push(
      ownerReadRoles.includes(role)
        ? `${role} can execute function ${sig} (ADR-005 §18: ${OWNER_READ_FUNCTION} only)`
        : `${role} can execute function ${sig}, which is not on the reviewed sign-in list (ADR-005a §2.2: no other function)`,
    );

  // 3. no privilege of the auth roles on any table, view, sequence or column (F2): table-level
  //    and column-level, PUBLIC included (has_*_privilege follows PUBLIC), and MAINTAIN on 17.
  const relations = await c.query<{ role: string; obj: string; kind: string }>(
    `select r.rolname::text as role, n.nspname || '.' || c.relname as obj,
            case when c.relkind = 'S' then 'sequence' else 'table' end as kind
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       cross join pg_roles r
      where r.rolname = any($1::text[]) and ${isUserSchema}
        and ((c.relkind in ('r', 'p', 'v', 'm', 'f')
              and (has_table_privilege(r.oid, c.oid, $2)
                   or has_any_column_privilege(r.oid, c.oid, $3)))
          or (c.relkind = 'S' and has_sequence_privilege(r.oid, c.oid, $4)))
      order by 2, 1`,
    [[...authRoles, ...ownerReadRoles], tablePrivileges, COLUMN_PRIVILEGES, SEQUENCE_PRIVILEGES],
  );
  for (const { role, obj, kind } of relations.rows)
    findings.push(
      `${role} has privileges on ${kind} ${obj} (ADR-005a §2.2: none; column grants and PUBLIC count)`,
    );

  // Large objects have their own ACLs (`lo_get` is executable by PUBLIC, so a SELECT grant is a
  // read). A NULL ACL means owner only.
  const largeObjects = await c.query<{ role: string; obj: string }>(
    `select r.rolname::text as role, m.oid::text as obj
       from pg_largeobject_metadata m cross join pg_roles r
      where r.rolname = any($1::text[])
        and exists (select 1 from aclexplode(m.lomacl) a where a.grantee in (0, r.oid))
      order by 2, 1`,
    [[...authRoles, ...ownerReadRoles]],
  );
  for (const { role, obj } of largeObjects.rows)
    findings.push(
      `${role} has privileges on large object ${obj} (ADR-005a §2.2: none; PUBLIC counts)`,
    );

  // 4. no grant option anywhere for any role checked here (F3). PostgreSQL refuses a grant option to
  //    PUBLIC ("grant options can only be granted to roles"), so PUBLIC cannot hold one.
  const grantable = await c.query<{ grantee: string; kind: string; obj: string }>(
    `with who as (select oid, rolname::text as name from pg_roles where rolname = any($1::text[]))
     select w.name as grantee, x.kind, x.obj
       from (
         select 'function' as kind, ${functionName} as obj, a.grantee
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace,
                aclexplode(p.proacl) a where a.is_grantable
         union all
         select 'relation', n.nspname || '.' || c.relname, a.grantee
           from pg_class c join pg_namespace n on n.oid = c.relnamespace,
                aclexplode(c.relacl) a where a.is_grantable
         union all
         select 'column', n.nspname || '.' || c.relname || '.' || t.attname, a.grantee
           from pg_attribute t join pg_class c on c.oid = t.attrelid
                join pg_namespace n on n.oid = c.relnamespace,
                aclexplode(t.attacl) a where a.is_grantable
         union all
         select 'schema', n.nspname, a.grantee
           from pg_namespace n, aclexplode(n.nspacl) a where a.is_grantable
         union all
         select 'large object', m.oid::text, a.grantee
           from pg_largeobject_metadata m, aclexplode(m.lomacl) a where a.is_grantable
         union all
         select 'type', n.nspname || '.' || t.typname, a.grantee
           from pg_type t join pg_namespace n on n.oid = t.typnamespace,
                aclexplode(t.typacl) a where a.is_grantable
         union all
         select 'database', d.datname, a.grantee
           from pg_database d, aclexplode(d.datacl) a
          where a.is_grantable and d.datname = current_database()
       ) x
       join who w on w.oid = x.grantee
      order by 1, 2, 3`,
    [everyRole],
  );
  for (const { grantee, kind, obj } of grantable.rows)
    findings.push(
      `${grantee} holds a privilege with grant option on ${kind} ${obj} (ADR-005a §2.5: none may)`,
    );

  // 5. nobody creates objects (F5, review of 3a note 5): name-resolution attacks (#208) need
  //    CREATE or TEMPORARY (TEMPORARY is checked by checkNoTemporary).
  const create = await c.query<{ role: string; obj: string; kind: string }>(
    `select r.rolname::text as role, n.nspname::text as obj, 'schema' as kind
       from pg_roles r cross join pg_namespace n
      where r.rolname = any($1::text[]) and ${isUserSchema}
        and has_schema_privilege(r.oid, n.oid, 'CREATE')
     union all
     select r.rolname::text, current_database()::text, 'database'
       from pg_roles r
      where r.rolname = any($1::text[]) and has_database_privilege(r.oid, current_database(), 'CREATE')
      order by 3, 2, 1`,
    [everyRole],
  );
  for (const { role, obj, kind } of create.rows)
    findings.push(
      kind === "schema"
        ? `${role} can create objects in schema ${obj} (check CREATE grants to PUBLIC and to the role)`
        : `${role} can create schemas in database ${obj} (check CREATE grants to PUBLIC and to the role)`,
    );

  // 6. the functions of the public routes (ADR-022 §2.7): callable by the API's roles, not by PUBLIC.
  //    A NULL ACL means PUBLIC may execute (the default of a function), so it is a finding too.
  for (const sig of RUNTIME_EXECUTE_FUNCTIONS) {
    const f = await c.query<{
      oid: string | null;
      public_ok: boolean | null;
      definer: boolean | null;
    }>(
      `select to_regprocedure($1)::oid::text as oid,
              (select p.prosecdef from pg_proc p where p.oid = to_regprocedure($1)) as definer,
              (select p.proacl is null or exists (select 1 from aclexplode(p.proacl) a
                                                   where a.grantee = 0 and a.privilege_type = 'EXECUTE')
                 from pg_proc p where p.oid = to_regprocedure($1)) as public_ok`,
      [sig],
    );
    const row = f.rows[0];
    if (row?.oid === null || row?.oid === undefined) {
      findings.push(
        `public-route function ${sig} does not exist (dropped, or RUNTIME_EXECUTE_FUNCTIONS is out of date)`,
      );
      continue;
    }
    if (row.definer !== true)
      findings.push(
        `public-route function ${sig} is not SECURITY DEFINER (ADR-022 §2.7: the API's role has no table grants)`,
      );
    if (row.public_ok === true)
      findings.push(`PUBLIC can execute public-route function ${sig} (ADR-022 §2.7: revoke it)`);
    // The login roles are NOINHERIT and reach the group by SET ROLE, so the group is the one to ask.
    const can = await c.query<{ ok: boolean }>(
      "select has_function_privilege($1, $2::oid, 'EXECUTE') as ok",
      [APP_ROLE, row.oid],
    );
    if (can.rows[0]?.ok !== true)
      findings.push(`${APP_ROLE} cannot execute public-route function ${sig} (ADR-022 §2.7)`);
  }

  if (findings.length === 0) return;
  const shown = findings.slice(0, MAX_FINDINGS);
  const more = findings.length - shown.length;
  throw new MigrateError(
    `privilege check failed: ${shown.join("; ")}${more > 0 ? `; and ${String(more)} more` : ""}`,
  );
}

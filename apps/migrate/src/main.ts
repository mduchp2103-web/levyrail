import { MIGRATIONS_FOLDER } from "@levyrail/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import {
  APP_ROLE,
  AUTH_ROLE,
  type MigrateConfig,
  MigrateError,
  type RoleFacts,
  authRoleProblems,
  loadMigrateConfig,
  migrateDiagnostic,
  roleProblems,
  scramVerifier,
} from "./config.js";

/**
 * Creates a login role of a pool (the runtime role of `levyrail_app`, or the auth role of
 * `levyrail_auth`), or resets its password, in one transaction. Only attributes a non-superuser
 * owner may name are named (PostgreSQL 16+ refuses SUPERUSER, BYPASSRLS, CREATEDB and REPLICATION
 * in ALTER ROLE from anyone else, even to switch them off); the checks refuse a role that has
 * them. The role name was validated as a plain identifier and the verifier is base64 plus `$:-`,
 * passed through `format(%L)`.
 */
async function ensureLoginRole(
  c: pg.ClientBase,
  role: string,
  password: string,
  group: string,
  variable: string,
): Promise<void> {
  await c.query("begin");
  try {
    // Never alter the role that runs the job, or one that owns objects: a login role is made for
    // this purpose only. (PostgreSQL would refuse most of it; this says why.)
    const self = await c.query<{ me: boolean }>("select current_user = $1 as me", [role]);
    if (self.rows[0]?.me !== false)
      throw new MigrateError(`${variable} must not be the role that runs the job`);
    const before = await roleFacts(c, role);
    if (before !== undefined && before.owned !== "0")
      throw new MigrateError(`role ${role} owns database objects and cannot be a login role`);
    const exists = await c.query("select 1 from pg_roles where rolname = $1", [role]);
    const verb = exists.rowCount === 0 ? "CREATE" : "ALTER";
    const stmt = await c.query<{ s: string }>(
      `select format('${verb} ROLE ${role} LOGIN NOINHERIT NOCREATEROLE PASSWORD %L', $1::text) as s`,
      [scramVerifier(password)],
    );
    const sql = stmt.rows[0]?.s;
    if (sql === undefined) throw new MigrateError("could not prepare the login role statement");
    await c.query(sql);
    await c.query(`GRANT ${group} TO ${role}`);
    // NOINHERIT + SET ROLE at login: the role has no right of its own, like the test connections.
    await c.query(`ALTER ROLE ${role} SET role = '${group}'`);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback");
    throw e;
  }
}

async function roleFacts(c: pg.ClientBase, role: string): Promise<RoleFacts | undefined> {
  const r = await c.query<RoleFacts>(
    `select r.rolcanlogin, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
            r.rolreplication, r.rolinherit,
            coalesce((select array_agg(g.rolname::text) from pg_auth_members m
                      join pg_roles g on g.oid = m.roleid where m.member = r.oid), '{}') as groups,
            (select count(*) from pg_auth_members m
              where m.member = r.oid and m.admin_option)::text as admin_groups,
            coalesce((select array_agg(s.setdatabase::text || ':' || cfg)
                        from pg_db_role_setting s, unnest(s.setconfig) cfg
                       where s.setrole = r.oid), '{}') as settings,
            ((select count(*) from pg_class where relowner = r.oid)
             + (select count(*) from pg_proc where proowner = r.oid)
             + (select count(*) from pg_namespace where nspowner = r.oid)
             + (select count(*) from pg_type where typowner = r.oid)
             + (select count(*) from pg_default_acl where defaclrole = r.oid)
             + (select count(*) from pg_database where datdba = r.oid))::text as owned,
            ((select count(*) from pg_class c, aclexplode(c.relacl) a where a.grantee = r.oid)
             + (select count(*) from pg_attribute t, aclexplode(t.attacl) a where a.grantee = r.oid)
             + (select count(*) from pg_proc p, aclexplode(p.proacl) a where a.grantee = r.oid)
             + (select count(*) from pg_namespace n, aclexplode(n.nspacl) a where a.grantee = r.oid)
             + (select count(*) from pg_database d, aclexplode(d.datacl) a
                 where a.grantee = r.oid))::text as direct_privileges
       from pg_roles r where r.rolname = $1`,
    [role],
  );
  return r.rows[0];
}

/**
 * Issue #212: no session role may create temporary objects. `PUBLIC` has `TEMPORARY` on a new
 * database; the job takes it away on every run (a second layer for #208) and then checks every
 * login role and its group role, which also catches a direct grant. It looks at
 * `current_database()`, so it is a step of its own and runs on the database being released.
 */
export async function checkNoTemporary(c: pg.ClientBase, roles: readonly string[]): Promise<void> {
  const bad: string[] = [];
  for (const role of roles) {
    const r = await c.query<{ t: boolean; db: string }>(
      "select has_database_privilege($1, current_database(), 'TEMP') as t, current_database() as db",
      [role],
    );
    // The database name is not a secret; the hint says where to look (PUBLIC, or a grant to the
    // role itself, which a non-owner job cannot revoke).
    if (r.rows[0]?.t !== false)
      bad.push(
        `role ${role} can create temporary objects (check the TEMPORARY grants to PUBLIC and to the role on database ${r.rows[0]?.db ?? "?"})`,
      );
  }
  if (bad.length > 0) throw new MigrateError(bad.join("; "));
}

export async function checkRuntimeRoles(c: pg.ClientBase, role: string): Promise<void> {
  const login = await roleFacts(c, role);
  if (login === undefined) throw new MigrateError(`runtime role ${role} does not exist`);
  const app = await roleFacts(c, APP_ROLE);
  if (app === undefined) throw new MigrateError(`role ${APP_ROLE} does not exist`);
  const bad = roleProblems(role, login, app);
  if (bad.length > 0) throw new MigrateError(bad.join("; "));
}

/**
 * ADR-005a §2.5, on the database being released: the auth login role is a member of
 * `levyrail_auth` only (and the runtime login of `levyrail_app` only, checked above); neither owns
 * anything or has BYPASSRLS; `levyrail_auth` has no privilege on any table; and no function it may
 * execute by explicit grant (the sign-in functions, by construction) can be executed by
 * `levyrail_app`. The list of those functions is the grants themselves, so a new sign-in function
 * is covered without a change here.
 */
export async function checkAuthRoles(c: pg.ClientBase, role: string): Promise<void> {
  const login = await roleFacts(c, role);
  if (login === undefined) throw new MigrateError(`auth runtime role ${role} does not exist`);
  const group = await roleFacts(c, AUTH_ROLE);
  if (group === undefined) throw new MigrateError(`role ${AUTH_ROLE} does not exist`);
  const bad = authRoleProblems(role, login, group);
  const tables = await c.query<{ n: string }>(
    `select count(*)::text as n from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p', 'v', 'm', 'f')
        and n.nspname <> 'information_schema' and n.nspname !~ '^pg_'
        and has_table_privilege($1, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')`,
    [AUTH_ROLE],
  );
  if (tables.rows[0]?.n !== "0")
    bad.push(`role ${AUTH_ROLE} has privileges on ${tables.rows[0]?.n ?? "?"} table(s)`);
  const shared = await c.query<{ f: string }>(
    `select p.oid::regprocedure::text as f from pg_proc p, aclexplode(p.proacl) a
      where a.grantee = (select oid from pg_roles where rolname = $1) and a.privilege_type = 'EXECUTE'
        and has_function_privilege($2, p.oid, 'EXECUTE') order by 1`,
    [AUTH_ROLE, APP_ROLE],
  );
  for (const row of shared.rows) bad.push(`sign-in function ${row.f} is executable by ${APP_ROLE}`);
  if (bad.length > 0) throw new MigrateError(bad.join("; "));
}

export interface MigrateResult {
  readonly lastMigrationHash: string;
  readonly runtimeRole: string;
  readonly authRuntimeRole?: string;
}

/** Runs the migrations as the owner, then prepares and checks the runtime roles. */
export async function runMigrations(config: MigrateConfig): Promise<MigrateResult> {
  const client = new pg.Client({ connectionString: config.migrationUrl });
  await client.connect();
  try {
    // One job at a time: a second one waits here, then finds everything applied.
    await client.query("select pg_advisory_lock(hashtext('levyrail.migrate'))");
    await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
    // Issue #212: the privilege is a database setting, not a migration (the tests of 0025/0026
    // create temporary objects as the runtime role on purpose). A no-op when already revoked; a
    // non-owner gets a warning only, and the check below then fails the job.
    const revoke = await client.query<{ s: string }>(
      "select format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database()) as s",
    );
    const revokeSql = revoke.rows[0]?.s;
    if (revokeSql === undefined) throw new MigrateError("could not prepare the TEMPORARY revoke");
    await client.query(revokeSql);
    if (config.runtimePassword !== undefined)
      await ensureLoginRole(
        client,
        config.runtimeRole,
        config.runtimePassword,
        APP_ROLE,
        "LEVYRAIL_RUNTIME_ROLE",
      );
    if (config.authRuntimeRole !== undefined && config.authRuntimePassword !== undefined)
      await ensureLoginRole(
        client,
        config.authRuntimeRole,
        config.authRuntimePassword,
        AUTH_ROLE,
        "LEVYRAIL_AUTH_RUNTIME_ROLE",
      );
    await checkRuntimeRoles(client, config.runtimeRole);
    if (config.authRuntimeRole !== undefined) await checkAuthRoles(client, config.authRuntimeRole);
    await checkNoTemporary(client, [
      config.runtimeRole,
      APP_ROLE,
      ...(config.authRuntimeRole === undefined ? [] : [config.authRuntimeRole, AUTH_ROLE]),
    ]);
    const last = await client.query<{ hash: string }>(
      "select hash from drizzle.__drizzle_migrations order by created_at desc limit 1",
    );
    const hash = last.rows[0]?.hash;
    if (hash === undefined) throw new MigrateError("no migration is recorded");
    return {
      lastMigrationHash: hash,
      runtimeRole: config.runtimeRole,
      ...(config.authRuntimeRole === undefined ? {} : { authRuntimeRole: config.authRuntimeRole }),
    };
  } finally {
    await client.end();
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  Promise.resolve()
    .then(() => runMigrations(loadMigrateConfig(process.env)))
    .then((r) => {
      const auth = r.authRuntimeRole === undefined ? "" : `; auth role ${r.authRuntimeRole} ok`;
      console.log(
        `migrated: last migration ${r.lastMigrationHash}; runtime role ${r.runtimeRole} ok${auth}`,
      );
    })
    .catch((e: unknown) => {
      console.error(migrateDiagnostic(e));
      process.exit(1);
    });
}

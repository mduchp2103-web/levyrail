import { MIGRATIONS_FOLDER } from "@levyrail/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import pg from "pg";
import {
  APP_ROLE,
  AUTH_ROLE,
  type MigrateConfig,
  MigrateError,
  OWNER_READ_ROLE,
  RUNTIME_LIMITS,
  type RoleFacts,
  WORKER_ROLE,
  authGroupProblems,
  limitProblems,
  loadMigrateConfig,
  loginProblems,
  migrateDiagnostic,
  ownerReadGroupProblems,
  roleProblems,
  scramVerifier,
  workerGroupProblems,
} from "./config.js";
import { type Retry, migrationFailure, migrationNames, whileBusy } from "./failure.js";
import { checkHistory, newestRecorded } from "./history.js";
import { checkPrivileges } from "./privileges.js";

/**
 * Creates a login role of a pool (the runtime role of `levyrail_app`, the auth role of
 * `levyrail_auth`, or the worker role of `levyrail_worker`), or resets its password, in one transaction. Only attributes a non-superuser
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
  label: string,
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
    try {
      await c.query(sql);
    } catch (e) {
      // PostgreSQL 16+: CREATEROLE may create roles, and alter only roles it has ADMIN OPTION on.
      if ((e as { code?: string }).code === "42501")
        throw new MigrateError(
          `the job's role may not ${verb.toLowerCase()} role ${role}: it needs CREATEROLE, and ADMIN OPTION on a role that already exists (ADR-003 check 1)`,
        );
      throw e;
    }
    try {
      await c.query(`GRANT ${group} TO ${role}`);
    } catch (e) {
      // PostgreSQL 16+: only a role with ADMIN OPTION on the group may grant it. The owner has it
      // when its own migration created the group role; not when the role was there before.
      if ((e as { code?: string }).code === "42501")
        throw new MigrateError(
          `the job's role cannot grant ${group}: it needs ADMIN OPTION on it (ADR-003 check 1)`,
        );
      throw e;
    }
    // NOINHERIT + SET ROLE at login: the role has no right of its own, like the test connections.
    await c.query(`ALTER ROLE ${role} SET role = '${group}'`);
    // #435: the transaction limits, as role defaults (the names and values are constants).
    for (const [name, value] of Object.entries(RUNTIME_LIMITS))
      await c.query(`ALTER ROLE ${role} SET ${name} = '${value}'`);
    // A role that was there before keeps whatever else it had (other memberships, settings, powers
    // the owner may not remove). The post-conditions run before COMMIT, so a refused role is
    // rolled back whole instead of being left with a new password and a new membership.
    const after = await roleFacts(c, role);
    const problems =
      after === undefined
        ? ["vanished"]
        : [...loginProblems(label, after, group), ...limitProblems(label, after)];
    if (problems.length > 0) throw new MigrateError(problems.join("; "));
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
            coalesce((select array_agg(distinct g.rolname::text) from pg_auth_members m
                      join pg_roles g on g.oid = m.roleid where m.member = r.oid), '{}') as groups,
            (select count(*) from pg_auth_members m
              where m.member = r.oid and m.admin_option)::text as admin_groups,
            coalesce((select array_agg(s.setdatabase::text || ':' || cfg)
                        from pg_db_role_setting s, unnest(s.setconfig) cfg
                       where s.setrole = r.oid
                         and s.setdatabase in (0, (select oid from pg_database
                                                    where datname = current_database()))), '{}') as settings,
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
  const bad = [...roleProblems(role, login, app), ...limitProblems(`runtime role ${role}`, login)];
  if (bad.length > 0) throw new MigrateError(bad.join("; "));
}

/**
 * ADR-005a §2.4 and §2.5, the role facts of the group role `levyrail_auth`: cannot log in, no
 * elevated attribute, member of no role, owns nothing, no settings. Runs on **every** release,
 * with or without an auth login configured: migration 0027 always creates the role.
 */
export async function checkAuthGroup(c: pg.ClientBase): Promise<void> {
  const group = await roleFacts(c, AUTH_ROLE);
  if (group === undefined) throw new MigrateError(`role ${AUTH_ROLE} does not exist`);
  const bad = authGroupProblems(group);
  if (bad.length > 0) throw new MigrateError(bad.join("; "));
}

/**
 * ADR-005a §2.4 and §2.5, the role facts of the auth pool's login role: can log in, NOINHERIT,
 * member of `levyrail_auth` only (so not of `levyrail_app`), owns nothing, no BYPASSRLS or
 * CREATEROLE or SUPERUSER, no direct privilege, its one setting `role=levyrail_auth`.
 */
export async function checkAuthLogin(c: pg.ClientBase, role: string): Promise<void> {
  const login = await roleFacts(c, role);
  if (login === undefined) throw new MigrateError(`auth runtime role ${role} does not exist`);
  const label = `auth runtime role ${role}`;
  const bad = [...loginProblems(label, login, AUTH_ROLE), ...limitProblems(label, login)];
  if (bad.length > 0) throw new MigrateError(bad.join("; "));
}

/**
 * ADR-015 §2.2 and §2.5, the role facts of the group role `levyrail_worker` (created by a
 * migration, so only checked when it exists): cannot log in, no elevated attribute, owns nothing,
 * no settings, member of `levyrail_app` only.
 */
export async function checkWorkerGroup(c: pg.ClientBase): Promise<void> {
  const group = await roleFacts(c, WORKER_ROLE);
  if (group === undefined) throw new MigrateError(`role ${WORKER_ROLE} does not exist`);
  const bad = workerGroupProblems(group);
  if (bad.length > 0) throw new MigrateError(bad.join("; "));
}

/**
 * ADR-015 §2.4 and §2.5, the role facts of the worker's login role: can log in, NOINHERIT, member
 * of `levyrail_worker` only (it reaches `levyrail_app` through it), owns nothing, no elevated
 * attribute, no direct privilege, its one setting `role=levyrail_worker`, and the two limits.
 */
export async function checkWorkerLogin(c: pg.ClientBase, role: string): Promise<void> {
  const login = await roleFacts(c, role);
  if (login === undefined) throw new MigrateError(`worker runtime role ${role} does not exist`);
  const label = `worker runtime role ${role}`;
  const bad = [...loginProblems(label, login, WORKER_ROLE), ...limitProblems(label, login)];
  if (bad.length > 0) throw new MigrateError(bad.join("; "));
}

/**
 * ADR-015 §2.4 and §2.5: the API's two logins (the runtime role and the auth role) are not members
 * of `levyrail_worker`, directly or through another role. A worker's right in the API's hands is
 * the one thing this group exists to prevent.
 */
export async function checkNoApiLoginInWorker(
  c: pg.ClientBase,
  logins: readonly string[],
): Promise<void> {
  const bad: string[] = [];
  for (const role of logins) {
    const r = await c.query<{ m: boolean | null }>(
      // A login that does not exist yet is no member of anything: checkRuntimeRoles names it.
      `select case when exists (select 1 from pg_roles where rolname = $1::name)
                   then pg_has_role($1::name, $2::name, 'MEMBER') else false end as m`,
      [role, WORKER_ROLE],
    );
    if (r.rows[0]?.m !== false) bad.push(`role ${role} is a member of ${WORKER_ROLE}`);
  }
  if (bad.length > 0) throw new MigrateError(bad.join("; "));
}

/** ADR-005 §18, the group role `levyrail_owner_read` (migration 0196): the plain group. */
export async function checkOwnerReadGroup(c: pg.ClientBase): Promise<void> {
  const group = await roleFacts(c, OWNER_READ_ROLE);
  if (group === undefined) throw new MigrateError(`role ${OWNER_READ_ROLE} does not exist`);
  const bad = ownerReadGroupProblems(group);
  if (bad.length > 0) throw new MigrateError(bad.join("; "));
}

/** ADR-005 §18 point 7: the login of the owner's page, a member of `levyrail_owner_read` only. */
export async function checkOwnerReadLogin(c: pg.ClientBase, role: string): Promise<void> {
  const login = await roleFacts(c, role);
  if (login === undefined) throw new MigrateError(`owner-read runtime role ${role} does not exist`);
  const label = `owner-read runtime role ${role}`;
  const bad = [...loginProblems(label, login, OWNER_READ_ROLE), ...limitProblems(label, login)];
  if (bad.length > 0) throw new MigrateError(bad.join("; "));
}

export interface MigrateResult {
  readonly lastMigrationHash: string;
  readonly runtimeRole: string;
  readonly authRuntimeRole?: string;
  /** Absent: `levyrail_worker` does not exist yet (before migration B of ADR-015), or no login role. */
  readonly workerRuntimeRole?: string;
  /** Absent: the login of the owner's page is not configured (the page is off). */
  readonly ownerReadRuntimeRole?: string;
}

/** Runs the migrations as the owner, then prepares and checks the runtime roles. */
export async function runMigrations(
  config: MigrateConfig,
  retry: Retry = {},
): Promise<MigrateResult> {
  const client = new pg.Client({ connectionString: config.migrationUrl });
  // A connection that drops also says so here, beside the query it fails; with no listener Node
  // would stop the job with a raw stack instead of the diagnostic (F16-36).
  client.on("error", () => undefined);
  await client.connect();
  try {
    // One job at a time: a second one waits here, then finds everything applied.
    await client.query("select pg_advisory_lock(hashtext('levyrail.migrate'))");
    // Issue #285: drizzle skips a file older than the newest recorded row, silently. Another
    // history is refused before anything is applied on top of it; afterwards every file of the
    // build must be recorded.
    const local = readMigrationFiles({ migrationsFolder: MIGRATIONS_FOLDER });
    await checkHistory(client, local, "before");
    const applied = await newestRecorded(client);
    const names = migrationNames(MIGRATIONS_FOLDER);
    await whileBusy(
      () =>
        migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER }).catch((e: unknown) => {
          throw migrationFailure(e, local, names, applied);
        }),
      retry,
    );
    await checkHistory(client, local, "after");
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
        `runtime role ${config.runtimeRole}`,
      );
    if (config.authRuntimeRole !== undefined && config.authRuntimePassword !== undefined)
      await ensureLoginRole(
        client,
        config.authRuntimeRole,
        config.authRuntimePassword,
        AUTH_ROLE,
        "LEVYRAIL_AUTH_RUNTIME_ROLE",
        `auth runtime role ${config.authRuntimeRole}`,
      );
    // ADR-015: the group role is made by a migration (not before the one that adds it), so
    // everything about the worker's login waits for it. Once it exists the password is required
    // outside development: a worker left on the old login would read every verify job on each
    // lease and record nothing.
    const workerGroupExists = (await roleFacts(client, WORKER_ROLE)) !== undefined;
    if (workerGroupExists && config.workerRuntimeRole !== undefined) {
      if (config.workerRuntimePassword !== undefined)
        await ensureLoginRole(
          client,
          config.workerRuntimeRole,
          config.workerRuntimePassword,
          WORKER_ROLE,
          "LEVYRAIL_WORKER_RUNTIME_ROLE",
          `worker runtime role ${config.workerRuntimeRole}`,
        );
    }
    if (
      workerGroupExists &&
      config.workerRuntimePassword === undefined &&
      config.development !== true
    )
      throw new MigrateError(
        `LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD is required once ${WORKER_ROLE} exists (ADR-015 §2.4)`,
      );
    const ownerReadLogin = config.ownerReadRuntimeRole;
    if (ownerReadLogin !== undefined && config.ownerReadRuntimePassword !== undefined)
      await ensureLoginRole(
        client,
        ownerReadLogin,
        config.ownerReadRuntimePassword,
        OWNER_READ_ROLE,
        "LEVYRAIL_OWNER_READ_RUNTIME_ROLE",
        `owner-read runtime role ${ownerReadLogin}`,
      );
    const workerLogin = workerGroupExists ? config.workerRuntimeRole : undefined;
    if (workerGroupExists)
      await checkNoApiLoginInWorker(client, [
        config.runtimeRole,
        ...(config.authRuntimeRole === undefined ? [] : [config.authRuntimeRole]),
      ]);
    await checkRuntimeRoles(client, config.runtimeRole);
    await checkAuthGroup(client);
    if (workerGroupExists) await checkWorkerGroup(client);
    if (config.authRuntimeRole !== undefined) await checkAuthLogin(client, config.authRuntimeRole);
    if (workerLogin !== undefined) await checkWorkerLogin(client, workerLogin);
    await checkOwnerReadGroup(client);
    if (ownerReadLogin !== undefined) await checkOwnerReadLogin(client, ownerReadLogin);
    const ownerReadRoles = [
      OWNER_READ_ROLE,
      ...(ownerReadLogin === undefined ? [] : [ownerReadLogin]),
    ];
    const workerRoles = workerGroupExists
      ? [WORKER_ROLE, ...(workerLogin === undefined ? [] : [workerLogin])]
      : [];
    await checkPrivileges(client, { ...config, workerRoles, ownerReadRoles });
    await checkNoTemporary(client, [
      config.runtimeRole,
      APP_ROLE,
      ...(config.authRuntimeRole === undefined ? [] : [config.authRuntimeRole, AUTH_ROLE]),
      ...workerRoles,
      ...ownerReadRoles,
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
      ...(workerLogin === undefined ? {} : { workerRuntimeRole: workerLogin }),
      ...(ownerReadLogin === undefined ? {} : { ownerReadRuntimeRole: ownerReadLogin }),
    };
  } finally {
    await client.end();
  }
}

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  Promise.resolve()
    .then(() =>
      runMigrations(loadMigrateConfig(process.env), {
        onBusy: (line) => {
          console.log(line);
        },
      }),
    )
    .then((r) => {
      const auth =
        r.authRuntimeRole === undefined
          ? "; auth login role not configured (not checked)"
          : `; auth role ${r.authRuntimeRole} ok`;
      const worker =
        r.workerRuntimeRole === undefined
          ? "; worker login role not configured or levyrail_worker not created yet (not checked)"
          : `; worker role ${r.workerRuntimeRole} ok`;
      const ownerRead =
        r.ownerReadRuntimeRole === undefined
          ? "; owner page login not configured (not checked)"
          : `; owner page role ${r.ownerReadRuntimeRole} ok`;
      console.log(
        `migrated: last migration ${r.lastMigrationHash}; runtime role ${r.runtimeRole} ok${auth}${worker}${ownerRead}`,
      );
    })
    .catch((e: unknown) => {
      console.error(migrateDiagnostic(e));
      process.exit(1);
    });
}

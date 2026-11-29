import { RuntimeEnvError, checkRuntimeEnv } from "@levyrail/contracts";
import { MIGRATIONS_FOLDER } from "@levyrail/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

type Env = Readonly<Record<string, string | undefined>>;

/** A configuration or post-condition failure. Messages name variables and roles, never values. */
export class MigrateError extends Error {
  override readonly name = "MigrateError";
}

export interface MigrateConfig {
  readonly migrationUrl: string;
  readonly runtimeRole: string;
  /** Absent → the runtime role is not created or changed, only checked if it exists. */
  readonly runtimePassword: string | undefined;
}

/** The group role every table grant goes to (migration 0002). */
const APP_ROLE = "levyrail_app";

export function loadMigrateConfig(env: Env): MigrateConfig {
  checkRuntimeEnv(env);
  const migrationUrl = env.MIGRATION_DATABASE_URL;
  if (migrationUrl === undefined || migrationUrl === "")
    throw new MigrateError("MIGRATION_DATABASE_URL is required");
  // The job holds the owner URL only. The runtime URL on the same process would mean the two
  // secret groups of spec LEV-005 §1.5 were attached to one service.
  if (env.DATABASE_URL !== undefined)
    throw new MigrateError("DATABASE_URL must not be set on the migration job");
  const runtimeRole = env.LEVYRAIL_RUNTIME_ROLE ?? "levyrail_runtime";
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(runtimeRole) || runtimeRole === APP_ROLE)
    throw new MigrateError("LEVYRAIL_RUNTIME_ROLE is not a valid role name");
  const runtimePassword = env.LEVYRAIL_RUNTIME_ROLE_PASSWORD;
  if (runtimePassword !== undefined && runtimePassword.length < 24)
    throw new MigrateError("LEVYRAIL_RUNTIME_ROLE_PASSWORD must be at least 24 characters");
  return { migrationUrl, runtimeRole, runtimePassword };
}

/**
 * Creates the runtime login role, or resets its password and attributes. The role name was
 * validated as a plain identifier; the password goes through `format(%L)` in the server.
 */
async function ensureRuntimeRole(c: pg.ClientBase, role: string, password: string): Promise<void> {
  const exists = await c.query("select 1 from pg_roles where rolname = $1", [role]);
  const verb = exists.rowCount === 0 ? "CREATE" : "ALTER";
  const stmt = await c.query<{ s: string }>(
    `select format('${verb} ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION NOINHERIT PASSWORD %L', $1::text) as s`,
    [password],
  );
  const sql = stmt.rows[0]?.s;
  if (sql === undefined) throw new MigrateError("could not prepare the runtime role statement");
  await c.query(sql);
  await c.query(`GRANT ${APP_ROLE} TO ${role}`);
  // NOINHERIT + SET ROLE at login: the role has no right of its own, like the test connections.
  await c.query(`ALTER ROLE ${role} SET role = '${APP_ROLE}'`);
}

/**
 * The post-conditions of spec LEV-005 §1.3, checked on every run: the runtime role can log in,
 * is no superuser, cannot bypass RLS or create roles or databases, is a member of
 * `levyrail_app` only, and owns nothing. A failed check fails the job (and so the release).
 */
export async function checkRuntimeRole(c: pg.ClientBase, role: string): Promise<void> {
  const r = await c.query<{
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolcreaterole: boolean;
    rolcreatedb: boolean;
    rolreplication: boolean;
    groups: string[];
    owned: string;
  }>(
    `select r.rolcanlogin, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
            r.rolreplication,
            coalesce((select array_agg(g.rolname::text) from pg_auth_members m
                      join pg_roles g on g.oid = m.roleid where m.member = r.oid), '{}') as groups,
            ((select count(*) from pg_class where relowner = r.oid)
             + (select count(*) from pg_proc where proowner = r.oid)
             + (select count(*) from pg_namespace where nspowner = r.oid)
             + (select count(*) from pg_database where datdba = r.oid))::text as owned
       from pg_roles r where r.rolname = $1`,
    [role],
  );
  const row = r.rows[0];
  if (row === undefined) throw new MigrateError(`runtime role ${role} does not exist`);
  const bad: string[] = [];
  if (!row.rolcanlogin) bad.push("cannot log in");
  if (row.rolsuper) bad.push("is superuser");
  if (row.rolbypassrls) bad.push("has BYPASSRLS");
  if (row.rolcreaterole) bad.push("has CREATEROLE");
  if (row.rolcreatedb) bad.push("has CREATEDB");
  if (row.rolreplication) bad.push("has REPLICATION");
  if (row.groups.length !== 1 || row.groups[0] !== APP_ROLE)
    bad.push(`must be a member of ${APP_ROLE} only`);
  if (row.owned !== "0") bad.push("owns database objects");
  if (bad.length > 0) throw new MigrateError(`runtime role ${role}: ${bad.join("; ")}`);
}

export interface MigrateResult {
  readonly lastMigrationHash: string;
  readonly runtimeRole: string;
}

/** Runs the migrations as the owner, then prepares and checks the runtime role. */
export async function runMigrations(config: MigrateConfig): Promise<MigrateResult> {
  const client = new pg.Client({ connectionString: config.migrationUrl });
  await client.connect();
  try {
    await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
    if (config.runtimePassword !== undefined)
      await ensureRuntimeRole(client, config.runtimeRole, config.runtimePassword);
    await checkRuntimeRole(client, config.runtimeRole);
    const last = await client.query<{ hash: string }>(
      "select hash from drizzle.__drizzle_migrations order by created_at desc limit 1",
    );
    const hash = last.rows[0]?.hash;
    if (hash === undefined) throw new MigrateError("no migration is recorded");
    return { lastMigrationHash: hash, runtimeRole: config.runtimeRole };
  } finally {
    await client.end();
  }
}

/** What the job prints when it stops: only messages that are fixed and secret-free. */
export function migrateDiagnostic(e: unknown): string {
  if (e instanceof MigrateError || e instanceof RuntimeEnvError) return `${e.name}: ${e.message}`;
  return "migration job stopped: unexpected error (details withheld)";
}

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  Promise.resolve()
    .then(() => runMigrations(loadMigrateConfig(process.env)))
    .then((r) => {
      console.log(
        `migrated: last migration ${r.lastMigrationHash}; runtime role ${r.runtimeRole} ok`,
      );
    })
    .catch((e: unknown) => {
      console.error(migrateDiagnostic(e));
      process.exit(1);
    });
}

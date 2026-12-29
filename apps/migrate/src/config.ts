import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { RuntimeEnvError, checkRuntimeEnv } from "@levyrail/contracts";

type Env = Readonly<Record<string, string | undefined>>;

/** A configuration or post-condition failure. Messages name variables and roles, never values. */
export class MigrateError extends Error {
  override readonly name = "MigrateError";
}

export interface MigrateConfig {
  readonly migrationUrl: string;
  readonly runtimeRole: string;
  /** Absent → the runtime role is not created or changed, only checked. */
  readonly runtimePassword: string | undefined;
  /**
   * The login role of the API's auth pool (ADR-005a §2.4, `DATABASE_URL_AUTH`). Opt-in: absent
   * unless `LEVYRAIL_AUTH_RUNTIME_ROLE` or its password is set, then the job neither creates nor
   * checks it (a deployment without sign-in).
   */
  readonly authRuntimeRole?: string | undefined;
  /** Absent → the auth login role is not created or changed, only checked. */
  readonly authRuntimePassword?: string | undefined;
  /**
   * ADR-015 §2.4: the worker's login role (`DATABASE_URL` of `levyrail-worker`), a member of
   * `levyrail_worker` only. Absent unless `LEVYRAIL_WORKER_RUNTIME_ROLE` or its password is set.
   * The group is created by a migration; once it exists the password is required outside
   * development (`runMigrations` decides, it is the one that sees the database).
   */
  readonly workerRuntimeRole?: string | undefined;
  /** Absent → the worker login role is not created or changed, only checked. */
  readonly workerRuntimePassword?: string | undefined;
  /**
   * ADR-005 §18: the login of the owner's page (`LEVYRAIL_OWNER_DATABASE_URL` of `levyrail-api`), a
   * member of `levyrail_owner_read` only. Opt-in everywhere: without its password the page is off.
   */
  readonly ownerReadRuntimeRole?: string | undefined;
  /** Absent → that login role is not created or changed, only checked. */
  readonly ownerReadRuntimePassword?: string | undefined;
  /** `LEVYRAIL_ENV=development`: the worker password may then stay unset. */
  readonly development?: boolean | undefined;
}

/** The group role every table grant goes to (migration 0002). */
export const APP_ROLE = "levyrail_app";

/** The second group role (ADR-005a): the only one that may run the sign-in functions. */
export const AUTH_ROLE = "levyrail_auth";

/** The third group role (ADR-015): the only one that may run `record_verification`. */
export const WORKER_ROLE = "levyrail_worker";

/** The group role of the owner's page (ADR-005 §18): the only one that may run `owner_totals`. */
export const OWNER_READ_ROLE = "levyrail_owner_read";

const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
// Printable ASCII only: the SCRAM verifier is computed here without SASLprep.
const PASSWORD_RULE = /^[\x21-\x7e]{24,256}$/;

function urlPassword(url: string): string | undefined {
  try {
    const password = decodeURIComponent(new URL(url).password);
    return password === "" ? undefined : password;
  } catch {
    return undefined; // not a URL the job can read a password from; the connection will say so
  }
}

export function loadMigrateConfig(env: Env): MigrateConfig {
  // Also refuses every development variable (the one shared list) outside development.
  checkRuntimeEnv(env);
  const migrationUrl = env.MIGRATION_DATABASE_URL;
  if (migrationUrl === undefined || migrationUrl === "")
    throw new MigrateError("MIGRATION_DATABASE_URL is required");
  // The job holds the owner URL only. The runtime URL on the same process would mean the two
  // secret groups of spec LEV-005 §1.5 were attached to one service.
  if (env.DATABASE_URL !== undefined)
    throw new MigrateError("DATABASE_URL must not be set on the migration job");
  if (env.DATABASE_URL_AUTH !== undefined)
    throw new MigrateError("DATABASE_URL_AUTH must not be set on the migration job");
  const runtimeRole = env.LEVYRAIL_RUNTIME_ROLE ?? "levyrail_runtime";
  if (
    !ROLE_NAME.test(runtimeRole) ||
    runtimeRole === APP_ROLE ||
    runtimeRole === AUTH_ROLE ||
    runtimeRole === WORKER_ROLE ||
    runtimeRole === OWNER_READ_ROLE
  )
    throw new MigrateError("LEVYRAIL_RUNTIME_ROLE is not a valid role name");
  const runtimePassword = env.LEVYRAIL_RUNTIME_ROLE_PASSWORD;
  if (runtimePassword !== undefined && !PASSWORD_RULE.test(runtimePassword))
    throw new MigrateError(
      "LEVYRAIL_RUNTIME_ROLE_PASSWORD must be 24 to 256 printable ASCII characters without spaces",
    );
  const authPassword = env.LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD;
  if (authPassword !== undefined && !PASSWORD_RULE.test(authPassword))
    throw new MigrateError(
      "LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD must be 24 to 256 printable ASCII characters without spaces",
    );
  if (authPassword !== undefined && authPassword === runtimePassword)
    throw new MigrateError(
      "LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD must differ from LEVYRAIL_RUNTIME_ROLE_PASSWORD",
    );
  const workerPassword = env.LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD;
  if (workerPassword !== undefined && !PASSWORD_RULE.test(workerPassword))
    throw new MigrateError(
      "LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD must be 24 to 256 printable ASCII characters without spaces",
    );
  for (const [name, other] of [
    ["LEVYRAIL_RUNTIME_ROLE_PASSWORD", runtimePassword],
    ["LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD", authPassword],
  ] as const)
    if (workerPassword !== undefined && workerPassword === other)
      throw new MigrateError(`LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD must differ from ${name}`);
  const ownerReadPassword = env.LEVYRAIL_OWNER_READ_RUNTIME_ROLE_PASSWORD;
  if (ownerReadPassword !== undefined && !PASSWORD_RULE.test(ownerReadPassword))
    throw new MigrateError(
      "LEVYRAIL_OWNER_READ_RUNTIME_ROLE_PASSWORD must be 24 to 256 printable ASCII characters without spaces",
    );
  for (const [name, other] of [
    ["LEVYRAIL_RUNTIME_ROLE_PASSWORD", runtimePassword],
    ["LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD", authPassword],
    ["LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD", workerPassword],
  ] as const)
    if (ownerReadPassword !== undefined && ownerReadPassword === other)
      throw new MigrateError(`LEVYRAIL_OWNER_READ_RUNTIME_ROLE_PASSWORD must differ from ${name}`);
  // Nor may any login share the owner's password (the URL is only read here, never printed).
  const ownerPassword = urlPassword(migrationUrl);
  for (const [name, value] of [
    ["LEVYRAIL_RUNTIME_ROLE_PASSWORD", runtimePassword],
    ["LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD", authPassword],
    ["LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD", workerPassword],
    ["LEVYRAIL_OWNER_READ_RUNTIME_ROLE_PASSWORD", ownerReadPassword],
  ] as const)
    if (value !== undefined && ownerPassword !== undefined && value === ownerPassword)
      throw new MigrateError(`${name} must differ from the password of MIGRATION_DATABASE_URL`);
  const authRuntimeRole =
    env.LEVYRAIL_AUTH_RUNTIME_ROLE ??
    (authPassword === undefined ? undefined : "levyrail_auth_runtime");
  if (
    authRuntimeRole !== undefined &&
    (!ROLE_NAME.test(authRuntimeRole) ||
      authRuntimeRole === APP_ROLE ||
      authRuntimeRole === AUTH_ROLE ||
      authRuntimeRole === runtimeRole)
  )
    throw new MigrateError("LEVYRAIL_AUTH_RUNTIME_ROLE is not a valid role name");
  const workerRuntimeRole =
    env.LEVYRAIL_WORKER_RUNTIME_ROLE ??
    (workerPassword === undefined ? undefined : "levyrail_worker_runtime");
  if (
    workerRuntimeRole !== undefined &&
    (!ROLE_NAME.test(workerRuntimeRole) ||
      workerRuntimeRole === APP_ROLE ||
      workerRuntimeRole === AUTH_ROLE ||
      workerRuntimeRole === WORKER_ROLE ||
      workerRuntimeRole === runtimeRole ||
      workerRuntimeRole === authRuntimeRole)
  )
    throw new MigrateError("LEVYRAIL_WORKER_RUNTIME_ROLE is not a valid role name");
  const ownerReadRuntimeRole =
    env.LEVYRAIL_OWNER_READ_RUNTIME_ROLE ??
    (ownerReadPassword === undefined ? undefined : "levyrail_owner_read_runtime");
  const taken: readonly (string | undefined)[] = [
    APP_ROLE,
    AUTH_ROLE,
    WORKER_ROLE,
    OWNER_READ_ROLE,
    runtimeRole,
    authRuntimeRole,
    workerRuntimeRole,
  ];
  if (
    ownerReadRuntimeRole !== undefined &&
    (!ROLE_NAME.test(ownerReadRuntimeRole) || taken.includes(ownerReadRuntimeRole))
  )
    throw new MigrateError("LEVYRAIL_OWNER_READ_RUNTIME_ROLE is not a valid role name");
  return {
    migrationUrl,
    runtimeRole,
    runtimePassword,
    authRuntimeRole,
    authRuntimePassword: authPassword,
    workerRuntimeRole,
    workerRuntimePassword: workerPassword,
    ownerReadRuntimeRole,
    ownerReadRuntimePassword: ownerReadPassword,
    development: env.LEVYRAIL_ENV === "development",
  };
}

/**
 * The SCRAM-SHA-256 verifier PostgreSQL stores (RFC 5803 form). Computing it here means the
 * password itself never appears in a statement, so it cannot reach a server log.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const hmac = (key: Buffer, text: string) => createHmac("sha256", key).update(text).digest();
  const stored = createHash("sha256").update(hmac(salted, "Client Key")).digest();
  const server = hmac(salted, "Server Key");
  const b64 = (b: Buffer) => b.toString("base64");
  return `SCRAM-SHA-256$${String(iterations)}:${b64(salt)}$${b64(stored)}:${b64(server)}`;
}

export interface RoleFacts {
  rolcanlogin: boolean;
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  rolreplication: boolean;
  rolinherit: boolean;
  groups: string[];
  admin_groups: string;
  settings: string[];
  owned: string;
  /** ACL entries that name the role itself (tables, columns, functions, schemas, database). */
  direct_privileges: string;
}

function powers(f: RoleFacts): string[] {
  const bad: string[] = [];
  if (f.rolsuper) bad.push("is superuser");
  if (f.rolbypassrls) bad.push("has BYPASSRLS");
  if (f.rolcreaterole) bad.push("has CREATEROLE");
  if (f.rolcreatedb) bad.push("has CREATEDB");
  if (f.rolreplication) bad.push("has REPLICATION");
  if (f.admin_groups !== "0") bad.push("has ADMIN OPTION on a role");
  if (f.owned !== "0") bad.push("owns database objects");
  return bad;
}

/**
 * The transaction limits the job gives every runtime login role (issue #435, review of #434 F2
 * and F6): a session that holds a transaction open holds locks the kill switch waits on. They are
 * role defaults for all databases. Limits of this design:
 * - both are USERSET: a session can raise its own, so this stops a forgotten transaction, not code
 *   that acts on purpose;
 * - a value a client sends when it connects overrides the role default: the API pools pass their
 *   own `idle_in_transaction_session_timeout` (2 x the request budget, apps/api/src/main.ts) and
 *   never more than the value here (issue #458; infra/test/api-idle-limit.test.ts compares the
 *   two), so the idle limit here is the longest in force for the API and the worker;
 *   `transaction_timeout` is the ceiling for every session of both.
 * 60 s is above the longest transaction of the worker.
 */
export const RUNTIME_LIMITS = {
  idle_in_transaction_session_timeout: "15s",
  transaction_timeout: "60s",
} as const;

const LIMIT_SETTING = new RegExp(`^0:(${Object.keys(RUNTIME_LIMITS).join("|")})=`);

/** The login role must have each limit, for all databases, with exactly the value above. */
export function limitProblems(label: string, login: RoleFacts): string[] {
  const bad: string[] = [];
  for (const [name, value] of Object.entries(RUNTIME_LIMITS)) {
    if (!login.settings.includes(`0:${name}=${value}`))
      bad.push(`${label} must have ${name}=${value} for all databases`);
  }
  return bad;
}

/** The login role of one pool: the rules of spec LEV-005 §1.3 and ADR-005a §2.4. */
export function loginProblems(label: string, login: RoleFacts, group: string): string[] {
  const own = powers(login);
  if (!login.rolcanlogin) own.push("cannot log in");
  if (login.rolinherit) own.push("must be NOINHERIT");
  // A session can SET ROLE NONE and act as the login role itself, so it must hold no grant.
  if (login.direct_privileges !== "0") own.push("has direct privileges");
  if (login.groups.length !== 1 || login.groups[0] !== group)
    own.push(`must be a member of ${group} only`);
  // The limits are checked by `limitProblems`; here they are not "another setting".
  const others = login.settings.filter((x) => !LIMIT_SETTING.test(x));
  if (others.length !== 1 || others[0] !== `0:role=${group}`)
    own.push(`must have the single setting role=${group} for all databases`);
  return own.map((w) => `${label} ${w}`);
}

/** The group role the session really acts as. */
function groupProblems(name: string, facts: RoleFacts): string[] {
  const group = powers(facts);
  if (facts.rolcanlogin) group.push("can log in");
  if (facts.groups.length !== 0) group.push("is a member of another role");
  if (facts.settings.length !== 0) group.push("has role settings");
  return group.map((w) => `role ${name} ${w}`);
}

/**
 * The post-conditions of spec LEV-005 §1.3, checked on every run, for **both** roles a runtime
 * session runs as:
 * - the login role: can log in, NOINHERIT, no elevated attribute, member of `levyrail_app` only
 *   and without ADMIN OPTION, owns nothing, and its only setting is `role=levyrail_app` for all
 *   databases (no per-database override), besides the two transaction limits, which are allowed
 *   here and checked by `limitProblems` (main.ts calls it next to this function);
 * - `levyrail_app`, the role the session really acts as: cannot log in, no elevated attribute,
 *   member of no role, owns nothing, no settings.
 * A failed check fails the job (and so the release).
 */
export function roleProblems(role: string, login: RoleFacts, app: RoleFacts): string[] {
  return [
    ...loginProblems(`runtime role ${role}`, login, APP_ROLE),
    ...groupProblems(APP_ROLE, app),
  ];
}

/** The group role `levyrail_auth` alone: checked on every run, whatever the job was given. */
export function authGroupProblems(group: RoleFacts): string[] {
  return groupProblems(AUTH_ROLE, group);
}

/** The group role `levyrail_owner_read` alone (ADR-005 §18): the plain group, member of nothing. */
export function ownerReadGroupProblems(group: RoleFacts): string[] {
  return groupProblems(OWNER_READ_ROLE, group);
}

/** The same rules for the auth pool's login role and `levyrail_auth` (ADR-005a §2.4, §2.5). */
export function authRoleProblems(role: string, login: RoleFacts, group: RoleFacts): string[] {
  return [
    ...loginProblems(`auth runtime role ${role}`, login, AUTH_ROLE),
    ...groupProblems(AUTH_ROLE, group),
  ];
}

/**
 * ADR-015 §2.2 and §2.5, the group role `levyrail_worker`: cannot log in, no elevated attribute,
 * owns nothing, no settings, and is a member of `levyrail_app` only (it inherits the tenant
 * privileges through that membership; its own direct privilege is `EXECUTE` on one function,
 * which `checkPrivileges` and the database test of `packages/db` compare with the reviewed list).
 */
export function workerGroupProblems(group: RoleFacts): string[] {
  const bad = powers(group);
  if (group.rolcanlogin) bad.push("can log in");
  if (group.groups.length !== 1 || group.groups[0] !== APP_ROLE)
    bad.push(`must be a member of ${APP_ROLE} only`);
  if (group.settings.length !== 0) bad.push("has role settings");
  return bad.map((w) => `role ${WORKER_ROLE} ${w}`);
}

/**
 * The code of a failed query or connection: PostgreSQL's SQLSTATE (`55P03`), or the system's word
 * (`ECONNRESET`). It says what went wrong and carries no value; anything that does not look like one
 * is not a code. Drizzle keeps the driver's error in `cause`.
 */
export function failureCode(e: unknown): string | null {
  for (let x = e, depth = 0; x instanceof Error && depth < 4; x = x.cause, depth++) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === "string" && /^(?:[0-9A-Z]{5}|E[A-Z_]{3,30})$/.test(code)) return code;
  }
  return null;
}

/**
 * What the job prints when it stops: only messages that are fixed and secret-free. An error the job
 * does not know gives its code (F16-36), never its text: that may hold a value or the connection.
 */
export function migrateDiagnostic(e: unknown): string {
  if (e instanceof MigrateError || e instanceof RuntimeEnvError) return `${e.name}: ${e.message}`;
  const code = failureCode(e);
  return code === null
    ? "migration job stopped: unexpected error (details withheld)"
    : `migration job stopped: unexpected error (${code}; details withheld)`;
}

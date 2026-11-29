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
}

/** The group role every table grant goes to (migration 0002). */
export const APP_ROLE = "levyrail_app";

/**
 * Development allowances (spec LEV-005 §1.4): outside development the job refuses to start when
 * one is present, even empty. The same list is in the API's start-up check; issue #192 asks C1
 * to move it into `checkRuntimeEnv`, after which this copy goes.
 */
const DEV_ONLY_VARIABLES = [
  "LEVYRAIL_DEV_PRIVATE_HOSTS",
  "NODE_EXTRA_CA_CERTS",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
] as const;

export function loadMigrateConfig(env: Env): MigrateConfig {
  const runtime = checkRuntimeEnv(env);
  if (runtime.env !== "development")
    for (const name of DEV_ONLY_VARIABLES)
      if (env[name] !== undefined)
        throw new MigrateError(`${name} must not be set unless LEVYRAIL_ENV=development`);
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
  // Printable ASCII only: the SCRAM verifier is computed here without SASLprep.
  if (runtimePassword !== undefined && !/^[\x21-\x7e]{24,256}$/.test(runtimePassword))
    throw new MigrateError(
      "LEVYRAIL_RUNTIME_ROLE_PASSWORD must be 24 to 256 printable ASCII characters without spaces",
    );
  return { migrationUrl, runtimeRole, runtimePassword };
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
 * The post-conditions of spec LEV-005 §1.3, checked on every run, for **both** roles a runtime
 * session runs as:
 * - the login role: can log in, NOINHERIT, no elevated attribute, member of `levyrail_app` only
 *   and without ADMIN OPTION, owns nothing, and its only setting is `role=levyrail_app` for all
 *   databases (no per-database override);
 * - `levyrail_app`, the role the session really acts as: cannot log in, no elevated attribute,
 *   member of no role, owns nothing, no settings.
 * A failed check fails the job (and so the release).
 */
export function roleProblems(role: string, login: RoleFacts, app: RoleFacts): string[] {
  const bad: string[] = [];
  const say = (who: string, what: string[]) => bad.push(...what.map((w) => `${who} ${w}`));
  const own = powers(login);
  if (!login.rolcanlogin) own.push("cannot log in");
  if (login.rolinherit) own.push("must be NOINHERIT");
  // A session can SET ROLE NONE and act as the login role itself, so it must hold no grant.
  if (login.direct_privileges !== "0") own.push("has direct privileges");
  if (login.groups.length !== 1 || login.groups[0] !== APP_ROLE)
    own.push(`must be a member of ${APP_ROLE} only`);
  if (login.settings.length !== 1 || login.settings[0] !== `0:role=${APP_ROLE}`)
    own.push(`must have the single setting role=${APP_ROLE} for all databases`);
  say(`runtime role ${role}`, own);
  const group = powers(app);
  if (app.rolcanlogin) group.push("can log in");
  if (app.groups.length !== 0) group.push("is a member of another role");
  if (app.settings.length !== 0) group.push("has role settings");
  say(`role ${APP_ROLE}`, group);
  return bad;
}

/** What the job prints when it stops: only messages that are fixed and secret-free. */
export function migrateDiagnostic(e: unknown): string {
  if (e instanceof MigrateError || e instanceof RuntimeEnvError) return `${e.name}: ${e.message}`;
  return "migration job stopped: unexpected error (details withheld)";
}

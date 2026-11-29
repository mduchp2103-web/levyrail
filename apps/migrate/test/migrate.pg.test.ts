// REAL POSTGRES. Spec LEV-005 §1.3 and §1.6: after the job, the runtime role logs in, works under
// row-level security as levyrail_app, and cannot run DDL or read the migration table.
// Two-tenant data: N/A here (the job creates roles and schema, no tenant rows); the RLS check
// below uses two orgs.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MigrateError,
  checkRuntimeRole,
  loadMigrateConfig,
  migrateDiagnostic,
  runMigrations,
} from "../src/main.js";

const admin = process.env.DATABASE_URL;
if (admin === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");

const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_migrate_${suffix}`;
const role = `levyrail_rt_${suffix}`;
const PASSWORD = `pw-canary-${randomBytes(12).toString("hex")}`;
const urlFor = (user?: string, password?: string) => {
  const u = new URL(admin ?? "postgres://x@localhost/x");
  u.pathname = `/${dbName}`;
  if (user !== undefined) u.username = user;
  if (password !== undefined) u.password = password;
  return u.toString();
};
async function withClient<T>(url: string, f: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await f(c);
  } finally {
    await c.end();
  }
}
const sqlError = async (c: pg.Client, q: string) =>
  c.query(q).then(
    () => "no error",
    (e: unknown) => (e as { code?: string }).code ?? "?",
  );

describe.skipIf(admin === undefined)("migration job on real PostgreSQL", () => {
  beforeAll(async () => {
    await withClient(admin ?? "", (c) => c.query(`create database ${dbName}`));
  }, 60_000);
  afterAll(async () => {
    await withClient(admin ?? "", async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      await c.query(`drop role if exists ${role}`);
    });
  });

  const env = () => ({
    LEVYRAIL_ENV: "production",
    MIGRATION_DATABASE_URL: urlFor(),
    LEVYRAIL_RUNTIME_ROLE: role,
    LEVYRAIL_RUNTIME_ROLE_PASSWORD: PASSWORD,
  });

  it("migrates, creates the runtime role, and is idempotent", async () => {
    const first = await runMigrations(loadMigrateConfig(env()));
    const second = await runMigrations(loadMigrateConfig(env()));
    expect(first.lastMigrationHash).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toEqual(first);
  }, 120_000);

  it("the runtime role logs in as levyrail_app and cannot run DDL or read the migration table", async () => {
    await withClient(urlFor(role, PASSWORD), async (c) => {
      const who = await c.query<{ current_user: string }>("select current_user");
      expect(who.rows[0]?.current_user).toBe("levyrail_app");
      for (const ddl of [
        "create table public.x_probe (id int)",
        "alter table organizations add column x_probe int",
        "drop table organizations",
        "create role x_probe_role",
        "select * from drizzle.__drizzle_migrations",
        "alter table organizations disable row level security",
      ])
        expect([ddl, await sqlError(c, ddl)]).toEqual([ddl, "42501"]);
      // Leaving the group role gives fewer rights, not more.
      await c.query("set role none");
      expect(await sqlError(c, "select 1 from organizations")).toBe("42501");
    });
  });

  it("row-level security applies to the runtime role: an org sees only itself", async () => {
    const [a, b] = await withClient(urlFor(), async (c) => {
      const r = await c.query<{ id: string }>(
        "insert into organizations (id, kind, name) values (gen_random_uuid(), 'platform', 'A'), (gen_random_uuid(), 'platform', 'B') returning id",
      );
      return r.rows.map((x) => x.id);
    });
    await withClient(urlFor(role, PASSWORD), async (c) => {
      expect((await c.query("select id from organizations")).rowCount).toBe(0); // default deny
      await c.query("begin");
      await c.query("select set_config('app.org_id', $1, true)", [a]);
      const seen = await c.query<{ id: string }>("select id from organizations");
      await c.query("commit");
      expect(seen.rows.map((x) => x.id)).toEqual([a]);
      expect(seen.rows.map((x) => x.id)).not.toContain(b);
    });
  });

  it("the job fails when the runtime role is too powerful, and repairs it when given the password", async () => {
    await withClient(urlFor(), (c) => c.query(`alter role ${role} bypassrls createrole`));
    const checkOnly = { ...env(), LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined };
    await expect(runMigrations(loadMigrateConfig(checkOnly))).rejects.toThrow(/BYPASSRLS/);
    await runMigrations(loadMigrateConfig(env()));
    await withClient(urlFor(), (c) => checkRuntimeRole(c, role));
  }, 120_000);

  it("a missing runtime role fails the job when no password is given", async () => {
    await expect(
      runMigrations(
        loadMigrateConfig({
          LEVYRAIL_ENV: "production",
          MIGRATION_DATABASE_URL: urlFor(),
          LEVYRAIL_RUNTIME_ROLE: `${role}_none`,
        }),
      ),
    ).rejects.toBeInstanceOf(MigrateError);
  }, 120_000);
});

describe("migration job configuration", () => {
  const ok = { LEVYRAIL_ENV: "production", MIGRATION_DATABASE_URL: "postgres://o:pw-canary@h/d" };
  it("refuses a bad environment, naming the variable and never a value", () => {
    const bad: [Record<string, string | undefined>, RegExp][] = [
      [{ ...ok, MIGRATION_DATABASE_URL: undefined }, /MIGRATION_DATABASE_URL/],
      [{ ...ok, DATABASE_URL: "postgres://r:pw-canary@h/d" }, /DATABASE_URL must not be set/],
      [{ ...ok, LEVYRAIL_RUNTIME_ROLE: 'x"; drop role y; --' }, /LEVYRAIL_RUNTIME_ROLE/],
      [{ ...ok, LEVYRAIL_RUNTIME_ROLE: "levyrail_app" }, /LEVYRAIL_RUNTIME_ROLE/],
      [{ ...ok, LEVYRAIL_RUNTIME_ROLE_PASSWORD: "canary-short" }, /LEVYRAIL_RUNTIME_ROLE_PASSWORD/],
      [{ ...ok, LEVYRAIL_ENV: "prod" }, /LEVYRAIL_ENV/],
      [{ ...ok, LEVYRAIL_DEV_PRIVATE_HOSTS: "wp-a.localhost" }, /LEVYRAIL_DEV_PRIVATE_HOSTS/],
    ];
    for (const [env, pattern] of bad) {
      let text = "no error";
      try {
        loadMigrateConfig(env);
      } catch (e) {
        text = migrateDiagnostic(e);
      }
      expect(text).toMatch(pattern);
      expect(text).not.toMatch(/canary/);
    }
  });
  it("an unexpected error prints a fixed line", () => {
    expect(migrateDiagnostic(new Error("connect postgres://o:pw-canary@h/d"))).not.toMatch(
      /canary/,
    );
  });
});

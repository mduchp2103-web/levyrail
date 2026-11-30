// REAL POSTGRES. Issue #212 (second layer for #208): `PUBLIC` has TEMPORARY on a new database and
// `levyrail_app` inherits it; the job revokes it on every run and fails the release when a runtime
// role can still create a temporary object. Runs as a NON-superuser owner with CREATEROLE, like a
// managed PostgreSQL (ADR-003). Two-tenant data: N/A (privileges only; no tenant rows).
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrateConfig } from "../src/config.js";
import { checkNoTemporary, runMigrations } from "../src/main.js";

const admin = process.env.DATABASE_URL;
if (admin === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");

const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_tmpjob_${suffix}`;
const owner = `levyrail_town_${suffix}`;
const runtime = `levyrail_trt_${suffix}`;
const OWNER_PASSWORD = `own-canary-${randomBytes(12).toString("hex")}`;
const RUNTIME_PASSWORD = `rt-canary-${randomBytes(12).toString("hex")}`;
const urlFor = (user: string, password: string) => {
  const u = new URL(admin ?? "postgres://x@localhost/x");
  u.pathname = `/${dbName}`;
  u.username = user;
  u.password = password;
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
const asAdmin = <T>(f: (c: pg.Client) => Promise<T>) => withClient(admin ?? "", f);
const asOwner = <T>(f: (c: pg.Client) => Promise<T>) =>
  withClient(urlFor(owner, OWNER_PASSWORD), f);
const sqlError = async (c: pg.Client, q: string) =>
  c.query(q).then(
    () => "no error",
    (e: unknown) => (e as { code?: string }).code ?? "?",
  );
const publicTemp = () =>
  asAdmin((c) =>
    c.query<{ t: boolean }>(
      `select exists (select 1 from pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
                      where d.datname = $1 and a.grantee = 0 and a.privilege_type = 'TEMPORARY') as t`,
      [dbName],
    ),
  ).then((r) => r.rows[0]?.t);

const env = (over: Record<string, string | undefined> = {}) => ({
  LEVYRAIL_ENV: "production",
  MIGRATION_DATABASE_URL: urlFor(owner, OWNER_PASSWORD),
  LEVYRAIL_RUNTIME_ROLE: runtime,
  LEVYRAIL_RUNTIME_ROLE_PASSWORD: RUNTIME_PASSWORD,
  ...over,
});
const checkOnly = () => loadMigrateConfig(env({ LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined }));

describe.skipIf(admin === undefined)("migration job: TEMPORARY (real PostgreSQL)", () => {
  beforeAll(async () => {
    await asAdmin(async (c) => {
      await c.query(
        `do $$ begin if not exists (select 1 from pg_roles where rolname = 'levyrail_app')
           then create role levyrail_app nologin nosuperuser nobypassrls; end if; end $$`,
      );
      await c.query(`create role ${owner} login createrole password '${OWNER_PASSWORD}'`);
      await c.query(`grant levyrail_app to ${owner} with admin option`);
      await c.query(`create database ${dbName} owner ${owner}`);
    });
  }, 60_000);
  afterAll(async () => {
    await asAdmin(async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      for (const r of [runtime, owner]) await c.query(`drop role if exists ${r}`);
    });
  });

  it("a new database lets PUBLIC create temporary objects; after the job nobody can", async () => {
    expect(await publicTemp()).toBe(true);
    await runMigrations(loadMigrateConfig(env()));
    expect(await publicTemp()).toBe(false);
    await withClient(urlFor(runtime, RUNTIME_PASSWORD), async (c) => {
      expect((await c.query<{ u: string }>("select current_user as u")).rows[0]?.u).toBe(
        "levyrail_app",
      );
      expect(await sqlError(c, "create temp table t_probe (i int)")).toBe("42501");
      // The attack of #208 needs a temporary object by name; a temporary view is refused too.
      expect(await sqlError(c, "create temp view v_probe as select 1")).toBe("42501");
    });
  }, 120_000);

  it("a regrant to PUBLIC is revoked again by the next run, even a check-only run", async () => {
    await asOwner((c) => c.query(`grant temporary on database ${dbName} to public`));
    expect(await publicTemp()).toBe(true);
    await runMigrations(checkOnly());
    expect(await publicTemp()).toBe(false);
  }, 120_000);

  it("fails the release when the group role holds TEMPORARY directly", async () => {
    // (A direct grant to the login role is caught earlier, as "has direct privileges": see
    // migrate.pg.test.ts.)
    await asOwner((c) => c.query(`grant temporary on database ${dbName} to levyrail_app`));
    try {
      await expect(runMigrations(checkOnly())).rejects.toThrow(
        /role levyrail_app can create temporary objects/,
      );
    } finally {
      await asOwner((c) => c.query(`revoke temporary on database ${dbName} from levyrail_app`));
    }
    await runMigrations(checkOnly());
  }, 120_000);

  it("the check itself names every role that can, and none that cannot", async () => {
    await asOwner((c) => c.query(`grant temporary on database ${dbName} to levyrail_app`));
    try {
      await expect(asOwner((c) => checkNoTemporary(c, [runtime, "levyrail_app"]))).rejects.toThrow(
        "role levyrail_app can create temporary objects",
      );
      await expect(asOwner((c) => checkNoTemporary(c, [runtime]))).resolves.toBeUndefined();
    } finally {
      await asOwner((c) => c.query(`revoke temporary on database ${dbName} from levyrail_app`));
    }
  });
});

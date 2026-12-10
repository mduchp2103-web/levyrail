// REAL POSTGRES. Spec LEV-005 §1.3 and §1.6: after the job, the runtime role logs in, works under
// row-level security as levyrail_app, and cannot run DDL or read the migration table.
// The job runs as a NON-superuser owner with CREATEROLE, like a managed PostgreSQL (ADR-003).
// Two-tenant data: N/A here (the job creates roles and schema, no tenant rows); the RLS check
// below uses two orgs.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MigrateError, loadMigrateConfig } from "../src/config.js";
import { checkRuntimeRoles, runMigrations } from "../src/main.js";

const admin = process.env.DATABASE_URL;
if (admin === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");

const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_migrate_${suffix}`;
const owner = `levyrail_own_${suffix}`;
const role = `levyrail_rt_${suffix}`;
const workerLogin = `levyrail_mwk_${suffix}`;
const WORKER_PASSWORD = `wk-canary-${randomBytes(12).toString("hex")}`;
const OWNER_PASSWORD = `own-canary-${randomBytes(12).toString("hex")}`;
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
    await withClient(admin ?? "", async (c) => {
      // The group role is cluster-wide and may exist already (other suites); the owner needs
      // ADMIN on it to grant it, which it has by itself when its own migration creates it.
      await c.query(
        `do $$ begin begin create role levyrail_app nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end; end $$`,
      );
      await c.query(`create role ${owner} login createrole password '${OWNER_PASSWORD}'`);
      await c.query(`grant levyrail_app to ${owner} with admin option`);
      // The group is made by migration 0107 in the first database of the cluster; the owner of this
      // one needs ADMIN on it to make the worker login (ADR-003 check 1).
      await c.query(
        `do $$ begin if exists (select 1 from pg_roles where rolname = 'levyrail_worker') then execute format('grant levyrail_worker to %I with admin option', '${owner}'); end if; end $$`,
      );
      await c.query(`create database ${dbName} owner ${owner}`);
    });
  }, 60_000);
  afterAll(async () => {
    await withClient(admin ?? "", async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      await c.query(`drop role if exists ${role}`);
      await c.query(`drop role if exists ${workerLogin}`);
      await c.query(`drop role if exists ${owner}`);
    });
  });

  const env = () => ({
    LEVYRAIL_ENV: "production",
    MIGRATION_DATABASE_URL: urlFor(owner, OWNER_PASSWORD),
    LEVYRAIL_RUNTIME_ROLE: role,
    LEVYRAIL_RUNTIME_ROLE_PASSWORD: PASSWORD,
    LEVYRAIL_WORKER_RUNTIME_ROLE: workerLogin,
    LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: WORKER_PASSWORD,
  });

  it("as a non-superuser owner: migrates, creates the runtime role, and a second run succeeds", async () => {
    const first = await runMigrations(loadMigrateConfig(env()));
    const second = await runMigrations(loadMigrateConfig(env()));
    expect(first.lastMigrationHash).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toEqual(first);
  }, 120_000);

  it("the password is stored as a SCRAM verifier computed by the job, never sent in clear", async () => {
    const stored = await withClient(admin ?? "", (c) =>
      c.query<{ rolpassword: string }>("select rolpassword from pg_authid where rolname = $1", [
        role,
      ]),
    );
    expect(stored.rows[0]?.rolpassword).toMatch(/^SCRAM-SHA-256\$4096:/);
    expect(stored.rows[0]?.rolpassword).not.toContain(PASSWORD);
  });

  it("the runtime role logs in with its password as levyrail_app and cannot run DDL or read the migration table", async () => {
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
        `alter role ${role} set role = '${owner}'`,
        `set role ${owner}`,
      ])
        expect([ddl, await sqlError(c, ddl)]).toEqual([ddl, "42501"]);
      // Leaving the group role gives fewer rights, not more.
      await c.query("set role none");
      expect(await sqlError(c, "select 1 from organizations")).toBe("42501");
    });
  });

  it("row-level security applies to the runtime role: an org sees only itself", async () => {
    const [a, b] = await withClient(urlFor(owner, OWNER_PASSWORD), async (c) => {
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

  it("the job fails when the runtime role is too powerful, and does not silently accept it", async () => {
    await withClient(admin ?? "", (c) => c.query(`alter role ${role} bypassrls createdb inherit`));
    const checkOnly = { ...env(), LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined };
    await expect(runMigrations(loadMigrateConfig(checkOnly))).rejects.toThrow(/BYPASSRLS/);
    // With the password the job repairs what an owner may repair (NOINHERIT); the rest needs a superuser,
    // so the job still fails rather than run a release on a role that skips RLS.
    await expect(runMigrations(loadMigrateConfig(env()))).rejects.toThrow(/BYPASSRLS/);
    await withClient(admin ?? "", (c) => c.query(`alter role ${role} nobypassrls nocreatedb`));
    await runMigrations(loadMigrateConfig(env()));
    await withClient(admin ?? "", (c) => checkRuntimeRoles(c, role));
  }, 120_000);

  it("a per-database override of the role setting fails the job", async () => {
    await withClient(admin ?? "", (c) =>
      c.query(`alter role ${role} in database ${dbName} set role = '${owner}'`),
    );
    const checkOnly = { ...env(), LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined };
    await expect(runMigrations(loadMigrateConfig(checkOnly))).rejects.toThrow(/single setting/);
    await withClient(admin ?? "", (c) =>
      c.query(`alter role ${role} in database ${dbName} reset role`),
    );
    await runMigrations(loadMigrateConfig(checkOnly));
  }, 120_000);

  it("a privilege granted directly to the runtime role fails the job (C4 review of #210)", async () => {
    // The role is NOINHERIT with SET role at login, but a session can SET ROLE NONE and then use
    // its own grants: it must have none.
    const checkOnly = { ...env(), LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined };
    for (const [grant, revoke] of [
      [`grant delete on organizations to ${role}`, `revoke delete on organizations from ${role}`],
      [
        `grant update (name) on organizations to ${role}`,
        `revoke update (name) on organizations from ${role}`,
      ],
      [`grant create on schema public to ${role}`, `revoke create on schema public from ${role}`],
      [
        `grant temporary on database ${dbName} to ${role}`,
        `revoke temporary on database ${dbName} from ${role}`,
      ],
    ] as const) {
      await withClient(urlFor(owner, OWNER_PASSWORD), (c) => c.query(grant));
      try {
        await expect(runMigrations(loadMigrateConfig(checkOnly))).rejects.toThrow(
          /has direct privileges/,
        );
      } finally {
        await withClient(urlFor(owner, OWNER_PASSWORD), (c) => c.query(revoke));
      }
    }
    await runMigrations(loadMigrateConfig(checkOnly));
  }, 120_000);

  it("the owner itself, or a role that owns objects, is refused as runtime role before it is touched", async () => {
    await expect(
      runMigrations(loadMigrateConfig({ ...env(), LEVYRAIL_RUNTIME_ROLE: owner })),
    ).rejects.toThrow(/must not be the role that runs the job/);
    const stillOwner = await withClient(admin ?? "", (c) =>
      c.query<{ rolinherit: boolean }>("select rolinherit from pg_roles where rolname = $1", [
        owner,
      ]),
    );
    expect(stillOwner.rows[0]?.rolinherit).toBe(true);
  }, 120_000);

  it("a missing runtime role fails the job when no password is given", async () => {
    const none = { ...env(), LEVYRAIL_RUNTIME_ROLE: `${role}_none` };
    await expect(
      runMigrations(loadMigrateConfig({ ...none, LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined })),
    ).rejects.toBeInstanceOf(MigrateError);
  }, 120_000);

  it("a failed role step leaves no half-made role behind", async () => {
    const half = `${role}_half`;
    // The grant fails: the owner loses ADMIN on the group role for this one run.
    await withClient(admin ?? "", (c) =>
      c.query(`revoke admin option for levyrail_app from ${owner} cascade`),
    );
    try {
      await expect(
        runMigrations(loadMigrateConfig({ ...env(), LEVYRAIL_RUNTIME_ROLE: half })),
      ).rejects.toThrow();
      const left = await withClient(admin ?? "", (c) =>
        c.query("select 1 from pg_roles where rolname = $1", [half]),
      );
      expect(left.rowCount).toBe(0);
    } finally {
      await withClient(admin ?? "", async (c) => {
        await c.query(`grant levyrail_app to ${owner} with admin option`);
        // The group is made by migration 0107 in the first database of the cluster; the owner of this
        // one needs ADMIN on it to make the worker login (ADR-003 check 1).
        await c.query(
          `do $$ begin if exists (select 1 from pg_roles where rolname = 'levyrail_worker') then execute format('grant levyrail_worker to %I with admin option', '${owner}'); end if; end $$`,
        );
        await c.query(`drop role if exists ${half}`);
      });
    }
  }, 120_000);
});

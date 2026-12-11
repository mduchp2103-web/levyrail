// REAL POSTGRES. ADR-015 §2.4–§2.5: once the group role `levyrail_worker` exists, the job creates
// and checks the worker's login role (`levyrail_worker_runtime`, member of `levyrail_worker` only)
// and checks that neither of the API's logins is a member of the group. Before it exists (the
// migration that creates it is later) the job does nothing about it. The group is cluster-wide, so
// this file makes it and drops it again; the files of this package run one after the other
// (vitest.config.ts: fileParallelism false) so no other file sees it.
// Runs as a NON-superuser owner with CREATEROLE, like a managed PostgreSQL (ADR-003).
// Two-tenant data: N/A (roles and privileges only; no tenant rows).
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MigrateError, loadMigrateConfig } from "../src/config.js";
import { checkWorkerGroup, runMigrations } from "../src/main.js";

const admin = process.env.DATABASE_URL;
if (admin === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");

const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_wkjob_${suffix}`;
const owner = `levyrail_wown_${suffix}`;
const runtime = `levyrail_wrt_${suffix}`;
const authLogin = `levyrail_wau_${suffix}`;
const workerLogin = `levyrail_wwk_${suffix}`;
const OWNER_PASSWORD = `own-canary-${randomBytes(12).toString("hex")}`;
const RUNTIME_PASSWORD = `rt-canary-${randomBytes(12).toString("hex")}`;
const AUTH_PASSWORD = `au-canary-${randomBytes(12).toString("hex")}`;
const WORKER_PASSWORD = `wk-canary-${randomBytes(12).toString("hex")}`;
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
const given = (sql: string) => asAdmin((c) => c.query(sql));

const env = (over: Record<string, string | undefined> = {}) => ({
  LEVYRAIL_ENV: "production",
  MIGRATION_DATABASE_URL: urlFor(owner, OWNER_PASSWORD),
  LEVYRAIL_RUNTIME_ROLE: runtime,
  LEVYRAIL_RUNTIME_ROLE_PASSWORD: RUNTIME_PASSWORD,
  LEVYRAIL_AUTH_RUNTIME_ROLE: authLogin,
  LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: AUTH_PASSWORD,
  LEVYRAIL_WORKER_RUNTIME_ROLE: workerLogin,
  LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: WORKER_PASSWORD,
  ...over,
});
const withoutWorkerPassword = { LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: undefined };
/** Check only, for every login: the job may not repair a role, the post-conditions must say so. */
const checkOnly = {
  LEVYRAIL_ENV: "development",
  LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined,
  LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: undefined,
  LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: undefined,
};
const failure = (f: Promise<unknown>) =>
  f.then(
    () => "no error",
    (e: unknown) => (e instanceof Error ? e.message : "?"),
  );

describe.skipIf(admin === undefined)(
  "migration job: worker login role (real PostgreSQL, ADR-015)",
  () => {
    beforeAll(async () => {
      await asAdmin(async (c) => {
        await c.query(
          `do $$ begin
             begin create role levyrail_app nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end;
             begin create role levyrail_auth nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end;
           end $$`,
        );
        await c.query(`create role ${owner} login createrole password '${OWNER_PASSWORD}'`);
        await c.query(`grant levyrail_app to ${owner} with admin option`);
        await c.query(`grant levyrail_auth to ${owner} with admin option`);
        await c.query(`create database ${dbName} owner ${owner}`);
      });
    }, 60_000);
    afterAll(async () => {
      await asAdmin(async (c) => {
        await c.query(`drop database if exists ${dbName} with (force)`);
        for (const r of [workerLogin, authLogin, runtime, owner])
          await c.query(`drop role if exists ${r}`);
      });
    });

    it("once the group exists the job creates the login, and a second run succeeds", async () => {
      // What the migration of ADR-015 does: the owner creates the group, so it holds ADMIN on it.
      await given(
        `do $$ begin
           begin create role levyrail_worker nologin nosuperuser nobypassrls;
           exception when duplicate_object or unique_violation then null; end;
         end $$`,
      );
      await given("grant levyrail_app to levyrail_worker");
      await given(`grant levyrail_worker to ${owner} with admin option`);
      const first = await runMigrations(loadMigrateConfig(env()));
      const second = await runMigrations(loadMigrateConfig(env()));
      expect(first.workerRuntimeRole).toBe(workerLogin);
      expect(second).toEqual(first);
      const stored = await asAdmin((c) =>
        c.query<{ rolpassword: string }>("select rolpassword from pg_authid where rolname = $1", [
          workerLogin,
        ]),
      );
      expect(stored.rows[0]?.rolpassword).toMatch(/^SCRAM-SHA-256\$4096:/);
      expect(stored.rows[0]?.rolpassword).not.toMatch(/canary/);
    }, 120_000);

    it("the worker login signs in as levyrail_worker, inherits the tenant privileges, owns nothing", async () => {
      await withClient(urlFor(workerLogin, WORKER_PASSWORD), async (c) => {
        const who = await c.query<{ u: string; s: string }>(
          "select current_user as u, session_user as s",
        );
        expect(who.rows[0]).toEqual({ u: "levyrail_worker", s: workerLogin });
        const reads = await c.query<{ ok: boolean }>(
          "select has_schema_privilege(current_user, 'drizzle', 'USAGE') as ok",
        );
        expect(reads.rows[0]?.ok).toBe(false); // nothing of the owner's is reachable
        const app = await c.query<{ m: boolean }>(
          "select pg_has_role(current_user, 'levyrail_app', 'MEMBER') as m",
        );
        expect(app.rows[0]?.m).toBe(true); // through the group, not directly
      });
      const direct = await given(
        `select r.rolname from pg_auth_members m join pg_roles g on g.oid = m.roleid
           join pg_roles r on r.oid = m.member
          where r.rolname = '${workerLogin}' order by 1, g.rolname`,
      );
      expect(direct.rowCount).toBe(1); // member of the group only
    });

    it("a password is required once the group exists, outside development", async () => {
      const text = await failure(runMigrations(loadMigrateConfig(env(withoutWorkerPassword))));
      expect(text).toMatch(/LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD is required/);
      expect(text).not.toMatch(/canary/);
      // The login is made already (check only): development may leave the password out.
      const dev = await runMigrations(loadMigrateConfig(env(checkOnly)));
      expect(dev.workerRuntimeRole).toBe(workerLogin);
      // No name and no password in development: nothing to check about the login, the group is.
      const none = await runMigrations(
        loadMigrateConfig(
          env({
            ...withoutWorkerPassword,
            LEVYRAIL_ENV: "development",
            LEVYRAIL_WORKER_RUNTIME_ROLE: undefined,
          }),
        ),
      );
      expect(none.workerRuntimeRole).toBeUndefined();
    }, 120_000);

    // [what is broken, how, how to repair it, what the job must say]
    const broken: [string, string, string, RegExp][] = [
      [
        "the worker login is also a member of levyrail_app",
        `grant levyrail_app to ${workerLogin}`,
        `revoke levyrail_app from ${workerLogin}`,
        /worker runtime role .* must be a member of levyrail_worker only/,
      ],
      [
        "the runtime login is a member of levyrail_worker (the API holding the worker's right)",
        `grant levyrail_worker to ${runtime}`,
        `revoke levyrail_worker from ${runtime}`,
        /role .* is a member of levyrail_worker/,
      ],
      [
        "the auth login is a member of levyrail_worker",
        `grant levyrail_worker to ${authLogin}`,
        `revoke levyrail_worker from ${authLogin}`,
        /role .* is a member of levyrail_worker/,
      ],
      [
        "the worker login can bypass row-level security",
        `alter role ${workerLogin} bypassrls`,
        `alter role ${workerLogin} nobypassrls`,
        /worker runtime role .* has BYPASSRLS/,
      ],
    ];
    it.each(broken)(
      "fails the release when %s",
      async (_what, wreck, repair, want) => {
        await given(wreck);
        try {
          // Check only (no password): the job may not repair a role, the post-condition must say so.
          const text = await failure(runMigrations(loadMigrateConfig(env(checkOnly))));
          expect([text]).toEqual([expect.stringMatching(want)]);
          expect(text).not.toMatch(/canary/);
        } finally {
          await given(repair);
        }
        const after = await runMigrations(loadMigrateConfig(env(checkOnly)));
        expect(after.workerRuntimeRole).toBe(workerLogin);
      },
      120_000,
    );

    // Wrecks of the GROUP `levyrail_worker`. A role lives in the cluster, not in one database, and
    // every other test file that migrates a database runs 0107 again (it grants `levyrail_app` to
    // the group) and checks the group after its own migration. A wreck COMMITTED here for the time
    // of a job run was repaired under this test (a false "no error") or seen by another file's
    // job (a false failure). So the wreck is made inside one transaction, the job's own check of
    // the group (`checkWorkerGroup`) is asked on the same connection, and the transaction is rolled
    // back: nothing is committed, so no other file sees it.
    // [what is broken, how, what the check says]
    const groupBroken: [string, string, RegExp][] = [
      [
        "the group can log in",
        "alter role levyrail_worker login",
        /role levyrail_worker can log in/,
      ],
      [
        "the group is not a member of levyrail_app",
        `do $$ declare g name; begin
           for g in select pg_get_userbyid(m.grantor) from pg_auth_members m
                     where m.roleid = 'levyrail_app'::regrole and m.member = 'levyrail_worker'::regrole
           loop execute format('revoke levyrail_app from levyrail_worker granted by %I', g); end loop;
         end $$`,
        /role levyrail_worker must be a member of levyrail_app only/,
      ],
      [
        "the group is also a member of levyrail_auth",
        "grant levyrail_auth to levyrail_worker",
        /role levyrail_worker must be a member of levyrail_app only/,
      ],
    ];
    it.each(groupBroken)(
      "fails the release when %s (the job's group check, in a transaction that is rolled back)",
      async (_what, wreck, want) => {
        const text = await asAdmin(async (c) => {
          await c.query("begin");
          try {
            await c.query(wreck);
            return await failure(checkWorkerGroup(c));
          } finally {
            await c.query("rollback");
          }
        });
        expect([text]).toEqual([expect.stringMatching(want)]);
        // Nothing stayed: the whole job still passes on the group as the migration left it.
        const after = await runMigrations(loadMigrateConfig(env(checkOnly)));
        expect(after.workerRuntimeRole).toBe(workerLogin);
      },
      120_000,
    );

    it("a runtime login that does not exist is named by the job, not a raw database error", async () => {
      // The group exists (the test above made it): the membership check must not ask the
      // database about a role it cannot find.
      const none = env({ ...checkOnly, LEVYRAIL_RUNTIME_ROLE: `${runtime}_none` });
      const error = await runMigrations(loadMigrateConfig(none)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MigrateError);
      expect((error as Error).message).toMatch(/runtime role .*_none.* does not exist/);
    }, 120_000);
  },
);

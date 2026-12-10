// REAL POSTGRES. ADR-005a §2.4–§2.5 and issue #212: the job also creates and checks the second
// login role (`levyrail_auth_runtime`, member of `levyrail_auth` only) and takes `TEMPORARY` on the
// database away from PUBLIC. Runs as a NON-superuser owner with CREATEROLE, like a managed
// PostgreSQL (ADR-003). Two-tenant data: N/A (roles and privileges only; no tenant rows).
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MigrateError, loadMigrateConfig } from "../src/config.js";
import { checkNoTemporary, runMigrations } from "../src/main.js";

const admin = process.env.DATABASE_URL;
if (admin === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");

const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_authjob_${suffix}`;
const owner = `levyrail_aown_${suffix}`;
const runtime = `levyrail_art_${suffix}`;
const workerLogin = `levyrail_awk_${suffix}`;
const WORKER_PASSWORD = `wk-canary-${randomBytes(12).toString("hex")}`;
const authLogin = `levyrail_aau_${suffix}`;
const OWNER_PASSWORD = `own-canary-${randomBytes(12).toString("hex")}`;
const RUNTIME_PASSWORD = `rt-canary-${randomBytes(12).toString("hex")}`;
const AUTH_PASSWORD = `au-canary-${randomBytes(12).toString("hex")}`;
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
const sqlError = async (c: pg.Client, q: string, params: unknown[] = []) =>
  c.query(q, params).then(
    () => "no error",
    (e: unknown) => (e as { code?: string }).code ?? "?",
  );
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

const env = (over: Record<string, string | undefined> = {}) => ({
  LEVYRAIL_ENV: "production",
  MIGRATION_DATABASE_URL: urlFor(owner, OWNER_PASSWORD),
  LEVYRAIL_RUNTIME_ROLE: runtime,
  LEVYRAIL_RUNTIME_ROLE_PASSWORD: RUNTIME_PASSWORD,
  LEVYRAIL_WORKER_RUNTIME_ROLE: workerLogin,
  LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: WORKER_PASSWORD,
  LEVYRAIL_AUTH_RUNTIME_ROLE: authLogin,
  LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: AUTH_PASSWORD,
  ...over,
});
/** Same job, passwords withheld: it may only check, never create or change a role. */
const checkOnly = () =>
  loadMigrateConfig(
    env({
      LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined,
      LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: undefined,
    }),
  );

describe.skipIf(admin === undefined)(
  "migration job: auth login role and TEMPORARY (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      await asAdmin(async (c) => {
        // The group roles are cluster-wide and may exist already (other suites); the owner needs
        // ADMIN on them to grant them, as it has by itself when its own migration creates them.
        await c.query(
          `do $$ begin
           begin create role levyrail_app nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end;
           begin create role levyrail_auth nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end;
         end $$`,
        );
        await c.query(`create role ${owner} login createrole password '${OWNER_PASSWORD}'`);
        await c.query(`grant levyrail_app to ${owner} with admin option`);
        // The group is made by migration 0107 in the first database of the cluster; the owner of this
        // one needs ADMIN on it to make the worker login (ADR-003 check 1).
        await c.query(
          `do $$ begin if exists (select 1 from pg_roles where rolname = 'levyrail_worker') then execute format('grant levyrail_worker to %I with admin option', '${owner}'); end if; end $$`,
        );
        await c.query(`grant levyrail_auth to ${owner} with admin option`);
        await c.query(`create database ${dbName} owner ${owner}`);
      });
    }, 60_000);
    afterAll(async () => {
      await asAdmin(async (c) => {
        await c.query(`drop database if exists ${dbName} with (force)`);
        for (const r of [workerLogin, authLogin, `${authLogin}_half`, runtime, owner])
          await c.query(`drop role if exists ${r}`);
      });
    });

    it("creates the auth login next to the runtime login, and a second run succeeds", async () => {
      const first = await runMigrations(loadMigrateConfig(env()));
      const second = await runMigrations(loadMigrateConfig(env()));
      expect(first.authRuntimeRole).toBe(authLogin);
      expect(second).toEqual(first);
      const stored = await asAdmin((c) =>
        c.query<{ rolname: string; rolpassword: string }>(
          "select rolname, rolpassword from pg_authid where rolname in ($1, $2)",
          [authLogin, runtime],
        ),
      );
      expect(stored.rowCount).toBe(2);
      for (const row of stored.rows) {
        expect(row.rolpassword).toMatch(/^SCRAM-SHA-256\$4096:/);
        expect(row.rolpassword).not.toMatch(/canary/);
      }
    }, 120_000);

    it("the auth login signs in as levyrail_auth, runs the sign-in functions and nothing else", async () => {
      await withClient(urlFor(authLogin, AUTH_PASSWORD), async (c) => {
        expect((await c.query<{ u: string }>("select current_user as u")).rows[0]?.u).toBe(
          "levyrail_auth",
        );
        const email = `auth-job-${suffix}@example.test`;
        const created = await c.query<{ ok: boolean }>(
          "select create_magic_link($1, $2, $3, interval '15 minutes', 3) as ok",
          [email, hash(`t-${suffix}`), hash("ip")],
        );
        expect(created.rows[0]?.ok).toBe(true);
        // 0105 (#385): the token is spent by the sign-in step; the old consume is not the role's.
        expect(
          await sqlError(c, "select * from consume_magic_link($1)", [hash(`t-${suffix}`)]),
        ).toBe("42501");
        const signedIn = await c.query<{ created: boolean }>(
          "select created from sign_in_with_magic_link($1, $2, $3, interval '1 hour', 1000, 1000000, 'USD', null)",
          [hash(`t-${suffix}`), hash(`s-${suffix}`), hash("ip")],
        );
        expect(signedIn.rows).toEqual([{ created: true }]);
        for (const q of [
          "select 1 from people",
          "select 1 from magic_link_tokens",
          "select 1 from organizations",
          "create table x_probe (id int)",
          "set role levyrail_app",
        ])
          expect([q, await sqlError(c, q)]).toEqual([q, "42501"]);
      });
    });

    it("the runtime login cannot run the sign-in functions (ADR-005a §2.2)", async () => {
      await withClient(urlFor(runtime, RUNTIME_PASSWORD), async (c) => {
        expect((await c.query<{ u: string }>("select current_user as u")).rows[0]?.u).toBe(
          "levyrail_app",
        );
        expect(
          await sqlError(c, "select create_magic_link($1, $2, $3, interval '15 minutes', 3)", [
            "x@example.test",
            hash("a"),
            hash("b"),
          ]),
        ).toBe("42501");
        expect(await sqlError(c, "select * from consume_magic_link($1)", [hash("a")])).toBe(
          "42501",
        );
        expect(await sqlError(c, "set role levyrail_auth")).toBe("42501");
      });
    });

    it("neither login can create a temporary object: TEMPORARY is revoked from PUBLIC (#212)", async () => {
      for (const [user, password] of [
        [runtime, RUNTIME_PASSWORD],
        [authLogin, AUTH_PASSWORD],
      ] as const)
        await withClient(urlFor(user, password), async (c) => {
          expect([user, await sqlError(c, "create temp table t_probe (i int)")]).toEqual([
            user,
            "42501",
          ]);
        });
      const left = await asAdmin((c) =>
        c.query<{ t: boolean }>("select has_database_privilege('levyrail_app', $1, 'TEMP') as t", [
          dbName,
        ]),
      );
      expect(left.rows[0]?.t).toBe(false);
    });

    const owned = (sql: string) => asOwner((c) => c.query(sql));
    const given = (sql: string) => asAdmin((c) => c.query(sql));
    // [what is broken, how, how to repair it, what the job must say]. The job revokes PUBLIC's
    // TEMPORARY itself on every run, so that one case calls the post-condition directly.
    const broken: [string, () => Promise<unknown>, () => Promise<unknown>, RegExp, boolean][] = [
      [
        "the auth login is also a member of levyrail_app",
        () => given(`grant levyrail_app to ${authLogin}`),
        () => given(`revoke levyrail_app from ${authLogin}`),
        /member of levyrail_auth only/,
        false,
      ],
      [
        "the runtime login is also a member of levyrail_auth",
        () => given(`grant levyrail_auth to ${runtime}`),
        () => given(`revoke levyrail_auth from ${runtime}`),
        /member of levyrail_app only/,
        false,
      ],
      [
        "the auth login can bypass row-level security",
        () => given(`alter role ${authLogin} bypassrls`),
        () => given(`alter role ${authLogin} nobypassrls`),
        /auth runtime role .* has BYPASSRLS/,
        false,
      ],
      [
        "the auth login holds a direct privilege",
        () => owned(`grant select on organizations to ${authLogin}`),
        () => owned(`revoke select on organizations from ${authLogin}`),
        /has direct privileges/,
        false,
      ],
      [
        "the group role levyrail_app may create temporary objects again",
        () => owned(`grant temporary on database ${dbName} to levyrail_app`),
        () => owned(`revoke temporary on database ${dbName} from levyrail_app`),
        /can create temporary objects/,
        false,
      ],
      [
        "the group role levyrail_auth may create temporary objects",
        () => owned(`grant temporary on database ${dbName} to levyrail_auth`),
        () => owned(`revoke temporary on database ${dbName} from levyrail_auth`),
        /role levyrail_auth can create temporary objects/,
        false,
      ],
      [
        "PUBLIC may create temporary objects again (post-condition)",
        () => owned(`grant temporary on database ${dbName} to public`),
        () => owned(`revoke temporary on database ${dbName} from public`),
        /can create temporary objects/,
        true,
      ],
    ];
    for (const [name, breakIt, repair, pattern, direct] of broken)
      it(`fails the job, and says why: ${name} (ADR-005a §2.5)`, async () => {
        await breakIt();
        try {
          const run = direct
            ? () =>
                asOwner((c) =>
                  checkNoTemporary(c, [runtime, "levyrail_app", authLogin, "levyrail_auth"]),
                )
            : () => runMigrations(checkOnly());
          await expect(run()).rejects.toThrow(pattern);
        } finally {
          await repair();
        }
        await runMigrations(checkOnly());
      }, 120_000);

    it("a missing auth login fails the job when no password is given", async () => {
      const none = env({
        LEVYRAIL_AUTH_RUNTIME_ROLE: `${authLogin}_none`,
        LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: undefined,
      });
      const failure = await runMigrations(loadMigrateConfig(none)).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(MigrateError);
      expect((failure as Error).message).toMatch(/auth runtime role .* does not exist/);
    }, 120_000);

    it("without the auth variables the job is what it was: no auth login is created or checked", async () => {
      const result = await runMigrations(
        loadMigrateConfig(
          env({
            LEVYRAIL_AUTH_RUNTIME_ROLE: undefined,
            LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: undefined,
          }),
        ),
      );
      expect(result.authRuntimeRole).toBeUndefined();
    }, 120_000);

    it("a failed auth role step leaves no half-made role behind", async () => {
      const half = `${authLogin}_half`;
      // The grant fails: the owner loses ADMIN on levyrail_auth for this one run.
      await asAdmin((c) => c.query(`revoke admin option for levyrail_auth from ${owner} cascade`));
      try {
        await expect(
          runMigrations(loadMigrateConfig(env({ LEVYRAIL_AUTH_RUNTIME_ROLE: half }))),
        ).rejects.toThrow(/cannot grant levyrail_auth: it needs ADMIN OPTION/);
        const left = await asAdmin((c) =>
          c.query("select 1 from pg_roles where rolname = $1", [half]),
        );
        expect(left.rowCount).toBe(0);
      } finally {
        await asAdmin(async (c) => {
          await c.query(`grant levyrail_auth to ${owner} with admin option`);
          await c.query(`drop role if exists ${half}`);
        });
        // REVOKE ... CASCADE also took the owner's grants made through that ADMIN OPTION.
        await runMigrations(loadMigrateConfig(env()));
      }
    }, 120_000);

    it("the group role levyrail_auth is checked on every run, even without an auth login configured", async () => {
      // A setting made for this database is what the job must refuse (settings of other databases are not).
      await asAdmin((c) =>
        c.query(`alter role levyrail_auth in database ${dbName} set statement_timeout = '5s'`),
      );
      try {
        const noAuth = {
          LEVYRAIL_AUTH_RUNTIME_ROLE: undefined,
          LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: undefined,
        };
        await expect(runMigrations(loadMigrateConfig(env(noAuth)))).rejects.toThrow(
          /role levyrail_auth has role settings/,
        );
      } finally {
        await asAdmin((c) =>
          c.query(`alter role levyrail_auth in database ${dbName} reset statement_timeout`),
        );
      }
      await runMigrations(checkOnly());
    }, 120_000);

    it("a role setting made for ANOTHER database of the cluster is not a finding of this one", async () => {
      // Found when suites ran side by side on one cluster: the role facts counted the settings of
      // every database, so a setting that one suite made in its own database failed another
      // suite's job. A setting only applies in its own database (or in all of them, database 0).
      const other = `${dbName}_other`;
      await asAdmin((c) => c.query(`create database ${other}`));
      try {
        await asAdmin((c) =>
          c.query(`alter role levyrail_auth in database ${other} set statement_timeout = '5s'`),
        );
        await runMigrations(checkOnly());
      } finally {
        await asAdmin((c) => c.query(`drop database if exists ${other} with (force)`));
      }
    }, 120_000);

    it("a role that was there before is refused whole: no new password, no new membership", async () => {
      const pre = `${authLogin}_pre`;
      const OLD = `old-canary-${randomBytes(12).toString("hex")}`;
      await asAdmin(async (c) => {
        await c.query(`create role ${pre} login password '${OLD}'`);
        await c.query(`grant levyrail_app to ${pre}`);
        // The owner may alter it (ADMIN OPTION), so the post-conditions are what stops the job.
        await c.query(`grant ${pre} to ${owner} with admin option`);
      });
      try {
        await expect(
          runMigrations(loadMigrateConfig(env({ LEVYRAIL_AUTH_RUNTIME_ROLE: pre }))),
        ).rejects.toThrow(/auth runtime role .* must be a member of levyrail_auth only/);
        const left = await asAdmin((c) =>
          c.query<{ auth: boolean; app: boolean }>(
            `select pg_has_role($1, 'levyrail_auth', 'member') as auth,
                    pg_has_role($1, 'levyrail_app', 'member') as app`,
            [pre],
          ),
        );
        // Still in levyrail_app only, and the password the job was given was never stored.
        expect(left.rows[0]).toMatchObject({ auth: false, app: true });
        await expect(
          withClient(urlFor(pre, AUTH_PASSWORD), (c) => c.query("select 1")),
        ).rejects.toThrow();
        await withClient(urlFor(pre, OLD), (c) => c.query("select 1"));
      } finally {
        await asAdmin(async (c) => {
          await c.query(`revoke levyrail_app from ${pre}`);
          await c.query(`drop role if exists ${pre}`);
        });
      }
    }, 120_000);

    it("a role the job's role may not alter is refused with a clear message and left alone", async () => {
      const foreign = `${authLogin}_foreign`;
      const OLD = `old-canary-${randomBytes(12).toString("hex")}`;
      await asAdmin((c) => c.query(`create role ${foreign} login password '${OLD}'`));
      try {
        await expect(
          runMigrations(loadMigrateConfig(env({ LEVYRAIL_AUTH_RUNTIME_ROLE: foreign }))),
        ).rejects.toThrow(/may not alter role .*needs CREATEROLE, and ADMIN OPTION/);
        await withClient(urlFor(foreign, OLD), (c) => c.query("select 1"));
      } finally {
        await asAdmin((c) => c.query(`drop role if exists ${foreign}`));
      }
    }, 120_000);

    it("a second grant of the same group by another grantor does not break the check", async () => {
      // PostgreSQL 16+ keeps one row per grantor; the job grants as the owner, this one as the
      // bootstrap superuser. The check must count roles, not rows.
      await asAdmin((c) => c.query(`grant levyrail_auth to ${authLogin}`));
      try {
        const rows = await asAdmin((c) =>
          c.query<{ n: string }>(
            `select count(*)::text as n from pg_auth_members m
              where m.member = (select oid from pg_roles where rolname = $1)
                and m.roleid = (select oid from pg_roles where rolname = 'levyrail_auth')`,
            [authLogin],
          ),
        );
        expect(Number(rows.rows[0]?.n)).toBeGreaterThanOrEqual(2);
        await runMigrations(checkOnly());
      } finally {
        await asAdmin((c) => c.query(`revoke levyrail_auth from ${authLogin}`));
      }
      await runMigrations(loadMigrateConfig(env()));
    }, 120_000);
  },
);

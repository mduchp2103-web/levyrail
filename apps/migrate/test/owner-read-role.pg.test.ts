// REAL POSTGRES. ADR-005 §18 point 7: the release job makes and checks the login of the owner's page
// (`levyrail_owner_read_runtime`, member of `levyrail_owner_read` only) from one password variable;
// without it nothing is made. In every release the group may run owner_totals() and nothing else.
// Runs as a NON-superuser owner with CREATEROLE, like a managed PostgreSQL (ADR-003). The group is
// cluster-wide: a wreck of it is made in a transaction that is rolled back.
// Two-tenant data: N/A (roles and privileges only; no tenant rows).
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrateConfig, migrateDiagnostic } from "../src/config.js";
import { checkOwnerReadGroup, runMigrations } from "../src/main.js";

const admin = process.env.DATABASE_URL;
if (admin === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");

const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_orjob_${suffix}`;
const owner = `levyrail_orown_${suffix}`;
const runtime = `levyrail_orrt_${suffix}`;
const login = `levyrail_orlg_${suffix}`;
const secret = (name: string) => `${name}-canary-${randomBytes(12).toString("hex")}`;
const OWNER_PASSWORD = secret("own");
const RUNTIME_PASSWORD = secret("rt");
const PASSWORD = secret("or");
const NAME = "LEVYRAIL_OWNER_READ_RUNTIME_ROLE";
const VARIABLE = "LEVYRAIL_OWNER_READ_RUNTIME_ROLE_PASSWORD";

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
const inDb = (sql: string) => {
  const u = new URL(admin ?? "postgres://x@localhost/x");
  u.pathname = `/${dbName}`;
  return withClient(u.toString(), (c) => c.query(sql));
};
const env = (over: Record<string, string | undefined> = {}) => ({
  LEVYRAIL_ENV: "development",
  MIGRATION_DATABASE_URL: urlFor(owner, OWNER_PASSWORD),
  LEVYRAIL_RUNTIME_ROLE: runtime,
  LEVYRAIL_RUNTIME_ROLE_PASSWORD: RUNTIME_PASSWORD,
  ...over,
});
const withLogin = { [NAME]: login, [VARIABLE]: PASSWORD };
const checkOnly = { [NAME]: login, LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined };
const failure = (f: Promise<unknown>) =>
  f.then(
    () => "no error",
    (e: unknown) => (e instanceof Error ? e.message : "?"),
  );
const run = (over: Record<string, string | undefined>) =>
  runMigrations(loadMigrateConfig(env(over)));

describe("the owner page's login: configuration (ADR-005 §18)", () => {
  const ok = { LEVYRAIL_ENV: "production", MIGRATION_DATABASE_URL: "postgres://o:pw-canary@h/d" };
  const refusal = (over: Record<string, string>) => {
    try {
      loadMigrateConfig({ ...ok, ...over });
      return "no error";
    } catch (e) {
      return migrateDiagnostic(e);
    }
  };
  it("is opt-in, also outside development; the password alone selects the name", () => {
    expect(loadMigrateConfig(ok).ownerReadRuntimeRole).toBeUndefined();
    const c = loadMigrateConfig({ ...ok, [VARIABLE]: PASSWORD });
    expect(c.ownerReadRuntimeRole).toBe("levyrail_owner_read_runtime");
    expect(c.ownerReadRuntimePassword).toBe(PASSWORD);
  });
  it("the group itself is no login of another pool", () => {
    expect(refusal({ LEVYRAIL_RUNTIME_ROLE: "levyrail_owner_read" })).toMatch(
      /LEVYRAIL_RUNTIME_ROLE is not a valid role name/,
    );
  });
  it("refuses a bad name or password and one that another login has, and never prints a value", () => {
    const bad: [Record<string, string>, RegExp][] = [
      [{ [VARIABLE]: "canary-short" }, /OWNER_READ_RUNTIME_ROLE_PASSWORD must be 24 to 256/],
      [{ [NAME]: "levyrail_owner_read" }, /OWNER_READ_RUNTIME_ROLE is not a valid role name/],
      [{ [NAME]: "levyrail_worker" }, /OWNER_READ_RUNTIME_ROLE is not a valid role name/],
      [{ [NAME]: "levyrail_runtime" }, /OWNER_READ_RUNTIME_ROLE is not a valid role name/],
      [{ [NAME]: 'x"; drop role y; --' }, /OWNER_READ_RUNTIME_ROLE is not a valid role name/],
      [{ MIGRATION_DATABASE_URL: `postgres://o:${PASSWORD}@h/d` }, /must differ from the password of MIGRATION/], // prettier-ignore
      ...["RUNTIME", "AUTH_RUNTIME", "WORKER_RUNTIME"].map(
        (n): [Record<string, string>, RegExp] => [
          { [`LEVYRAIL_${n}_ROLE_PASSWORD`]: PASSWORD },
          new RegExp(
            `OWNER_READ_RUNTIME_ROLE_PASSWORD must differ from LEVYRAIL_${n}_ROLE_PASSWORD`,
          ),
        ],
      ),
    ];
    for (const [over, want] of bad) {
      const text = refusal({ [VARIABLE]: PASSWORD, ...over });
      expect(text).toMatch(want);
      expect(text).not.toMatch(/canary/);
    }
  });
});

describe.skipIf(admin === undefined)("the owner page's login (real PostgreSQL)", () => {
  beforeAll(async () => {
    await asAdmin(async (c) => {
      await c.query(
        `do $$ begin
           begin create role levyrail_app nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end;
           begin create role levyrail_auth nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end;
           begin create role levyrail_worker nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end;
           begin create role levyrail_owner_read nologin nosuperuser nobypassrls; exception when duplicate_object or unique_violation then null; end;
         end $$`,
      );
      await c.query(`create role ${owner} login createrole password '${OWNER_PASSWORD}'`);
      for (const g of ["levyrail_app", "levyrail_auth", "levyrail_worker", "levyrail_owner_read"])
        await c.query(`grant ${g} to ${owner} with admin option`);
      await c.query(`create database ${dbName} owner ${owner}`);
    });
  }, 60_000);
  afterAll(async () => {
    await asAdmin(async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      for (const r of [login, runtime, owner]) await c.query(`drop role if exists ${r}`);
    });
  });

  it("without the variable no login is made and the release passes", async () => {
    expect((await run({})).ownerReadRuntimeRole).toBeUndefined();
    const { rows } = await asAdmin(
      (c) =>
      c.query("select 1 from pg_auth_members m join pg_roles r on r.oid = m.member where m.roleid = 'levyrail_owner_read'::regrole and r.rolname = $1", [login]), // prettier-ignore
    );
    expect(rows).toEqual([]);
  }, 120_000);

  it("with it, the login reads the totals and nothing else; a second run succeeds", async () => {
    expect((await run(withLogin)).ownerReadRuntimeRole).toBe(login);
    expect((await run(withLogin)).ownerReadRuntimeRole).toBe(login);
    await withClient(urlFor(login, PASSWORD), async (c) => {
      const totals = await c.query<{ t: string }>("select public.owner_totals()::text as t");
      expect((JSON.parse(totals.rows[0]?.t ?? "{}") as { days?: unknown[] }).days).toHaveLength(90);
      const code = (sql: string) =>
        c.query(sql).then(
          () => "ok",
          (e: unknown) => (e as { code?: string }).code,
        );
      for (const sql of [
        "select count(*) from public.organizations",
        "select * from public.ops_snapshot()",
        "create table public.x (a int)",
        "create temp table x (a int)",
        "set role levyrail_app",
      ])
        expect([sql, await code(sql)]).toEqual([sql, "42501"]);
    });
  }, 120_000);

  const broken: [string, string, string, RegExp][] = [
    ["the login is also in levyrail_app", `grant levyrail_app to ${login}`, `revoke levyrail_app from ${login}`, /owner-read runtime role .* must be a member of levyrail_owner_read only/],
    ["the group may read a table", "grant select on public.organizations to levyrail_owner_read", "revoke select on public.organizations from levyrail_owner_read", /levyrail_owner_read has privileges on table public\.organizations/],
    ["the login may read a column", `grant select (email) on public.people to ${login}`, `revoke select (email) on public.people from ${login}`, /has direct privileges|has privileges on table public\.people/],
    ["the group may run another function", "grant execute on function public.ops_snapshot() to levyrail_owner_read", "revoke execute on function public.ops_snapshot() from levyrail_owner_read", /levyrail_owner_read can execute function public\.ops_snapshot\(\)/],
    ["the runtime role may read the totals", "grant execute on function public.owner_totals() to levyrail_app", "revoke execute on function public.owner_totals() from levyrail_app", /levyrail_app can execute public\.owner_totals\(\)/],
    ["a role that the job does not know may read the totals", "grant execute on function public.owner_totals() to levyrail_ops", "revoke execute on function public.owner_totals() from levyrail_ops", /levyrail_ops can execute public\.owner_totals\(\)/],
    ["the group may not read the totals", "revoke execute on function public.owner_totals() from levyrail_owner_read", "grant execute on function public.owner_totals() to levyrail_owner_read", /levyrail_owner_read cannot execute public\.owner_totals\(\)/],
    ["the group may pass its right on", "grant execute on function public.owner_totals() to levyrail_owner_read with grant option", "revoke grant option for execute on function public.owner_totals() from levyrail_owner_read", /levyrail_owner_read holds a privilege with grant option/],
    ["the group may create objects", "grant create on schema public to levyrail_owner_read", "revoke create on schema public from levyrail_owner_read", /levyrail_owner_read can create objects in schema public/],
    ["the group may make temporary objects", `grant temporary on database ${dbName} to levyrail_owner_read`, `revoke temporary on database ${dbName} from levyrail_owner_read`, /levyrail_owner_read can create temporary objects/],
    // The group is cluster-wide: this setting is for this database only, so no other test sees it.
    ["the group is not the plain group", `alter role levyrail_owner_read in database ${dbName} set work_mem = '8MB'`, `alter role levyrail_owner_read in database ${dbName} reset work_mem`, /role levyrail_owner_read has role settings/],
    ["a limit of the login is longer", `alter role ${login} set transaction_timeout = '61s'`, `alter role ${login} set transaction_timeout = '60s'`, /owner-read runtime role .* must have transaction_timeout=60s for all databases/],
    ["a limit of the login is gone", `alter role ${login} reset idle_in_transaction_session_timeout`, `alter role ${login} set idle_in_transaction_session_timeout = '15s'`, /owner-read runtime role .* must have idle_in_transaction_session_timeout=15s for all databases/],
    ["the group may read a large object", "select lo_create(720725); grant select on large object 720725 to levyrail_owner_read", "select lo_unlink(720725)", /levyrail_owner_read has privileges on large object 720725/],
    ["everyone may read the totals", "grant execute on function public.owner_totals() to public", "revoke execute on function public.owner_totals() from public", /PUBLIC can execute public\.owner_totals\(\)/],
  ]; // prettier-ignore
  it.each(broken)(
    "fails the release when %s",
    async (_what, wreck, repair, want) => {
      await inDb(wreck);
      try {
        const text = await failure(run(checkOnly));
        expect([text]).toEqual([expect.stringMatching(want)]);
        expect(text).not.toMatch(/canary/);
      } finally {
        await inDb(repair);
      }
      expect((await run(checkOnly)).ownerReadRuntimeRole).toBe(login);
    },
    120_000,
  );

  it.each([
    ["alter role levyrail_owner_read login", /role levyrail_owner_read can log in/],
    ["grant levyrail_app to levyrail_owner_read", /role levyrail_owner_read is a member of another role/],
  ] as const)("the group's own check refuses: %s", async (wreck, want) => {
    const text = await asAdmin(async (c) => {
      await c.query("begin");
      try {
        await c.query(wreck);
        return await failure(checkOwnerReadGroup(c));
      } finally {
        await c.query("rollback");
      }
    });
    expect(text).toMatch(want);
  }); // prettier-ignore
});

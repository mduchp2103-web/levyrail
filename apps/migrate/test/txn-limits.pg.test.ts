// REAL POSTGRES 17. Issue #435 (LEV-012, review of #434 F2 and F6): a runtime session that keeps a
// transaction open holds locks the kill switch waits on. The job gives both login roles a
// database-enforced limit as a role default: idle in transaction 15 s, a transaction 60 s. Runs as
// a NON-superuser owner with CREATEROLE like a managed PostgreSQL (ADR-003). Two-tenant data: N/A
// (roles and settings only). Honest limit: both parameters are USERSET, so a session can raise its
// own limit with SET; the default stops a forgotten transaction, not code that acts on purpose.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrateConfig } from "../src/config.js";
import { runMigrations } from "../src/main.js";

const admin = process.env.DATABASE_URL;
if (admin === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");

const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_limits_${suffix}`;
const owner = `levyrail_lown_${suffix}`;
const runtime = `levyrail_lrt_${suffix}`;
const workerLogin = `levyrail_lwk_${suffix}`;
const WORKER_PASSWORD = `wk-canary-${randomBytes(12).toString("hex")}`;
const authLogin = `levyrail_lau_${suffix}`;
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
const show = async (c: pg.Client, name: string) =>
  (await c.query<{ v: string }>(`select current_setting($1) as v`, [name])).rows[0]?.v;

describe.skipIf(admin === undefined)("login roles carry a transaction time limit (#435)", () => {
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
      // The group is made by migration 0107 in the first database of the cluster; the owner of this
      // one needs ADMIN on it to make the worker login (ADR-003 check 1).
      await c.query(
        `do $$ begin if exists (select 1 from pg_roles where rolname = 'levyrail_worker') then execute format('grant levyrail_worker to %I with admin option', '${owner}'); end if; end $$`,
      );
      await c.query(`grant levyrail_auth to ${owner} with admin option`);
      await c.query(`create database ${dbName} owner ${owner}`);
    });
    await runMigrations(loadMigrateConfig(env()));
  }, 120_000);
  afterAll(async () => {
    await asAdmin(async (c) => {
      await c.query(`drop database if exists ${dbName} with (force)`);
      for (const r of [workerLogin, authLogin, runtime, owner])
        await c.query(`drop role if exists ${r}`);
    });
  });

  it("both login roles open sessions with the limits, and the group roles carry none", async () => {
    for (const [user, password] of [
      [runtime, RUNTIME_PASSWORD],
      [authLogin, AUTH_PASSWORD],
    ] as const) {
      await withClient(urlFor(user, password), async (c) => {
        expect(await show(c, "idle_in_transaction_session_timeout")).toBe("15s");
        expect(await show(c, "transaction_timeout")).toBe("1min");
      });
    }
    const groups = await asAdmin((c) =>
      c.query(
        `select 1 from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
          where r.rolname in ('levyrail_app', 'levyrail_auth') and s.setdatabase in (0, (select oid from pg_database where datname = $1))`,
        [dbName],
      ),
    );
    expect(groups.rowCount).toBe(0);
  });

  it("a runtime session that keeps a transaction open and silent is ended by the database; one that raised its own limit is not (the documented limit)", async () => {
    const open = async () => {
      const c = new pg.Client({ connectionString: urlFor(runtime, RUNTIME_PASSWORD) });
      c.on("error", () => undefined); // the server ends the connection on purpose
      await c.connect();
      return c;
    };
    const forgotten = await open();
    const raised = await open();
    try {
      // USERSET: the session can lift its own limit; that is what the limit cannot stop
      await raised.query("set idle_in_transaction_session_timeout = 0");
      for (const c of [forgotten, raised]) {
        await c.query("begin");
        await c.query("select 1");
      }
      await new Promise((r) => setTimeout(r, 17_000));
      const alive = (c: pg.Client) =>
        c.query("select 1").then(
          () => "open",
          () => "ended",
        );
      expect(await alive(forgotten)).toBe("ended");
      expect(await alive(raised)).toBe("open");
    } finally {
      await forgotten.end().catch(() => undefined);
      await raised.end().catch(() => undefined);
    }
  }, 60_000);

  it("a login role that was there before gets the limits on the next run", async () => {
    await asAdmin(async (c) => {
      await c.query(`alter role ${runtime} reset idle_in_transaction_session_timeout`);
      await c.query(`alter role ${runtime} reset transaction_timeout`);
    });
    // the check alone (passwords withheld) now refuses the release
    const checkOnly = loadMigrateConfig(
      env({
        LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined,
        LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: undefined,
      }),
    );
    await expect(runMigrations(checkOnly)).rejects.toThrow(
      /idle_in_transaction_session_timeout=15s/,
    );
    await runMigrations(loadMigrateConfig(env()));
    await withClient(urlFor(runtime, RUNTIME_PASSWORD), async (c) => {
      expect(await show(c, "idle_in_transaction_session_timeout")).toBe("15s");
    });
  }, 120_000);

  it("a limit that was changed or removed after the release fails the check-only run", async () => {
    const checkOnly = loadMigrateConfig(
      env({
        LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined,
        LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: undefined,
      }),
    );
    await runMigrations(checkOnly); // green first
    for (const [role, change, pattern] of [
      [runtime, "set transaction_timeout = 0", /transaction_timeout=60s/],
      [
        authLogin,
        "set idle_in_transaction_session_timeout = '1h'",
        /idle_in_transaction_session_timeout=15s/,
      ],
    ] as const) {
      await asAdmin((c) => c.query(`alter role ${role} ${change}`));
      try {
        await expect(runMigrations(checkOnly)).rejects.toThrow(pattern);
      } finally {
        await runMigrations(loadMigrateConfig(env()));
      }
    }
  }, 180_000);
});

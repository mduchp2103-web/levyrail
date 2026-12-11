// REAL POSTGRES. The release job checks the sign-in functions against ONE list, AUTH_ROLE_FUNCTIONS
// of @levyrail/db (#368), the list `packages/db` compares with the database in its own test. Here
// the list is given one more entry (a mocked export), so a job that kept a list of its own would
// not see it: it must refuse a database that lacks the function, accept one where only
// `levyrail_auth` runs it, and refuse one where `levyrail_app` runs it too. Two-tenant data: N/A,
// roles and privileges only.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MigrateError, loadMigrateConfig } from "../src/config.js";
import { runMigrations } from "../src/main.js";

// vi.mock is hoisted above every other statement, so the name it adds is declared with vi.hoisted.
const { EXTRA } = vi.hoisted(() => ({ EXTRA: "public.extra_sign_in_for_list_test()" }));

vi.mock("@levyrail/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@levyrail/db")>();
  return {
    ...real,
    AUTH_ROLE_FUNCTIONS: Object.freeze([...real.AUTH_ROLE_FUNCTIONS, EXTRA]),
  };
});

const admin = process.env.DATABASE_URL;
if (admin === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");

const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_plist_${suffix}`;
const owner = `levyrail_plown_${suffix}`;
const runtime = `levyrail_plrt_${suffix}`;
const workerLogin = `levyrail_plwk_${suffix}`;
const WORKER_PASSWORD = `wk-canary-${randomBytes(12).toString("hex")}`;
const authLogin = `levyrail_plau_${suffix}`;
const OWNER_PASSWORD = `own-canary-${randomBytes(12).toString("hex")}`;
const RUNTIME_PASSWORD = `rt-canary-${randomBytes(12).toString("hex")}`;
const AUTH_PASSWORD = `au-canary-${randomBytes(12).toString("hex")}`;
const urlFor = (user: string | undefined, password: string | undefined, db: string) => {
  const u = new URL(admin ?? "postgres://x@localhost/x");
  u.pathname = `/${db}`;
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
const asAdmin = <T>(f: (c: pg.Client) => Promise<T>) => withClient(admin ?? "", f);
const inDb = <T>(f: (c: pg.Client) => Promise<T>) =>
  withClient(urlFor(undefined, undefined, dbName), f);
const config = () =>
  loadMigrateConfig({
    LEVYRAIL_ENV: "production",
    MIGRATION_DATABASE_URL: urlFor(owner, OWNER_PASSWORD, dbName),
    LEVYRAIL_RUNTIME_ROLE: runtime,
    LEVYRAIL_RUNTIME_ROLE_PASSWORD: RUNTIME_PASSWORD,
    LEVYRAIL_WORKER_RUNTIME_ROLE: workerLogin,
    LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: WORKER_PASSWORD,
    LEVYRAIL_AUTH_RUNTIME_ROLE: authLogin,
    LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: AUTH_PASSWORD,
  });
const failure = () =>
  runMigrations(config()).then(
    () => undefined,
    (e: unknown) => e,
  );

describe.skipIf(admin === undefined)(
  "migration job: one list of sign-in functions, from @levyrail/db (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      await asAdmin(async (c) => {
        await c.query(
          `do $$ begin
             begin create role levyrail_app nologin nosuperuser nobypassrls;
             exception when duplicate_object or unique_violation then null; end;
             begin create role levyrail_auth nologin nosuperuser nobypassrls;
             exception when duplicate_object or unique_violation then null; end;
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
    }, 120_000);
    afterAll(async () => {
      await asAdmin(async (c) => {
        await c.query(`drop database if exists ${dbName} with (force)`);
        for (const r of [workerLogin, authLogin, runtime, owner])
          await c.query(`drop role if exists ${r}`);
      });
    });

    it("refuses a database that lacks an entry of the shared list", async () => {
      const e = await failure();
      expect(e).toBeInstanceOf(MigrateError);
      expect((e as Error).message).toContain(`sign-in function ${EXTRA} does not exist`);
      expect((e as Error).message).not.toMatch(/canary/);
    }, 120_000);

    it("accepts the entry when only levyrail_auth runs it, and refuses it once levyrail_app does", async () => {
      await inDb((c) =>
        c.query(
          `set role ${owner};
           create function ${EXTRA} returns integer language sql security definer
             set search_path = pg_catalog, pg_temp as 'select 1';
           revoke all on function ${EXTRA} from public;
           grant execute on function ${EXTRA} to levyrail_auth;
           reset role;`,
        ),
      );
      await expect(runMigrations(config())).resolves.toBeDefined();

      await inDb((c) => c.query(`grant execute on function ${EXTRA} to levyrail_app`));
      const e = await failure();
      expect(e).toBeInstanceOf(MigrateError);
      expect((e as Error).message).toContain(`levyrail_app can execute sign-in function ${EXTRA}`);
      expect((e as Error).message).not.toMatch(/canary/);

      await inDb((c) => c.query(`revoke execute on function ${EXTRA} from levyrail_app`));
      await expect(runMigrations(config())).resolves.toBeDefined();
    }, 120_000);
  },
);

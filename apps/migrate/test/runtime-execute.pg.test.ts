// REAL POSTGRES. ADR-022 §2.7: the release check refuses a database in which a function of the public
// routes (`reserve_plan`) cannot be executed by `levyrail_app` (the group the API's login sets its
// role to), can be executed by PUBLIC (a granted PUBLIC or a NULL ACL), or no longer exists. Each case
// breaks one thing as the owner, expects the job to refuse with a fixed message naming the function,
// undoes it, and expects the job to pass again. Two-tenant data: N/A, roles and privileges only.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MigrateError, loadMigrateConfig } from "../src/config.js";
import { runMigrations } from "../src/main.js";

const admin = process.env.DATABASE_URL;
if (admin === undefined && process.env.CI !== undefined)
  throw new Error("DATABASE_URL must be set in CI: the real-Postgres group may not be skipped");

const suffix = randomBytes(5).toString("hex");
const dbName = `levyrail_rexec_${suffix}`;
const owner = `levyrail_rxown_${suffix}`;
const runtime = `levyrail_rxrt_${suffix}`;
const workerLogin = `levyrail_rxwk_${suffix}`;
const WORKER_PASSWORD = `wk-canary-${randomBytes(12).toString("hex")}`;
const authLogin = `levyrail_rxau_${suffix}`;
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
/** A superuser on the cluster (default database). */
const asAdmin = <T>(f: (c: pg.Client) => Promise<T>) => withClient(admin ?? "", f);
/** A superuser on the database under test. */
const inDb = <T>(f: (c: pg.Client) => Promise<T>) =>
  withClient(urlFor(undefined, undefined, dbName), f);

const env = (over: Record<string, string | undefined> = {}) => ({
  LEVYRAIL_ENV: "production",
  MIGRATION_DATABASE_URL: urlFor(owner, OWNER_PASSWORD, dbName),
  LEVYRAIL_RUNTIME_ROLE: runtime,
  LEVYRAIL_RUNTIME_ROLE_PASSWORD: RUNTIME_PASSWORD,
  LEVYRAIL_WORKER_RUNTIME_ROLE: workerLogin,
  LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: WORKER_PASSWORD,
  LEVYRAIL_AUTH_RUNTIME_ROLE: authLogin,
  LEVYRAIL_AUTH_RUNTIME_ROLE_PASSWORD: AUTH_PASSWORD,
  ...over,
});
/** The job with both logins configured. */
const full = () => loadMigrateConfig(env());
const RESERVE = "public.reserve_plan(text,text,integer,boolean,text)";

describe.skipIf(admin === undefined)(
  "migration job: public-route function privileges (real PostgreSQL)",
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
        await c.query(
          `do $$ begin if exists (select 1 from pg_roles where rolname = 'levyrail_worker') then execute format('grant levyrail_worker to %I with admin option', '${owner}'); end if; end $$`,
        );
        await c.query(`grant levyrail_auth to ${owner} with admin option`);
        await c.query(`create database ${dbName} owner ${owner}`);
      });
      await runMigrations(full());
    }, 120_000);
    afterAll(async () => {
      await asAdmin(async (c) => {
        await c.query(`drop database if exists ${dbName} with (force)`);
        for (const r of [workerLogin, authLogin, runtime, owner])
          await c.query(`drop role if exists ${r}`);
      });
    });

    const getDef = () =>
      inDb(
        async (c) =>
          (
            await c.query<{ d: string }>("select pg_get_functiondef($1::regprocedure) as d", [
              RESERVE,
            ])
          ).rows[0]?.d ?? "",
      );

    /** Breaks one thing, expects the job to refuse with `message`, undoes it, expects it to pass again. */
    async function breaks(apply: string, undo: string, message: RegExp): Promise<void> {
      await inDb((c) => c.query(apply));
      try {
        const e = await runMigrations(full()).then(
          () => undefined,
          (x: unknown) => x,
        );
        expect(e).toBeInstanceOf(MigrateError);
        expect((e as Error).message).toMatch(message);
        expect((e as Error).message).not.toMatch(/canary/);
      } finally {
        await inDb((c) => c.query(undo));
      }
      await expect(runMigrations(full())).resolves.toBeDefined();
    }

    it("passes on the migrated database", async () => {
      await expect(runMigrations(full())).resolves.toBeDefined();
    });

    it("a function levyrail_app lost EXECUTE on is refused", async () => {
      await breaks(
        `revoke execute on function ${RESERVE} from levyrail_app`,
        `grant execute on function ${RESERVE} to levyrail_app`,
        /levyrail_app cannot execute public-route function public\.reserve_plan\(/,
      );
    });

    it("EXECUTE for PUBLIC is refused", async () => {
      await breaks(
        `grant execute on function ${RESERVE} to public`,
        `revoke execute on function ${RESERVE} from public`,
        /PUBLIC can execute public-route function public\.reserve_plan\(/,
      );
    });

    it("a function recreated without its REVOKE/GRANT (ACL NULL = PUBLIC EXECUTE) is refused", async () => {
      const def = await getDef();
      expect(def).toMatch(/SECURITY DEFINER/);
      await breaks(
        `set role ${owner}; drop function ${RESERVE}; ${def}; reset role;`,
        `set role ${owner}; revoke all on function ${RESERVE} from public;
       grant execute on function ${RESERVE} to levyrail_app; reset role;`,
        /PUBLIC can execute public-route function public\.reserve_plan\(/,
      );
    });

    it("a function recreated as SECURITY INVOKER is refused", async () => {
      const def = await getDef();
      const invoker = def.replace(/SECURITY DEFINER/, "SECURITY INVOKER");
      expect(invoker).not.toBe(def);
      await breaks(
        `set role ${owner}; drop function ${RESERVE}; ${invoker};
       revoke all on function ${RESERVE} from public;
       grant execute on function ${RESERVE} to levyrail_app; reset role;`,
        `set role ${owner}; drop function ${RESERVE}; ${def};
       revoke all on function ${RESERVE} from public;
       grant execute on function ${RESERVE} to levyrail_app; reset role;`,
        /public-route function public\.reserve_plan\([^)]*\) is not SECURITY DEFINER/,
      );
    });

    it("a function that no longer exists is refused", async () => {
      const def = await getDef();
      await breaks(
        `set role ${owner}; drop function ${RESERVE}; reset role;`,
        `set role ${owner}; ${def}; revoke all on function ${RESERVE} from public;
       grant execute on function ${RESERVE} to levyrail_app; reset role;`,
        /public-route function public\.reserve_plan\([^)]*\) does not exist/,
      );
    });
  },
);

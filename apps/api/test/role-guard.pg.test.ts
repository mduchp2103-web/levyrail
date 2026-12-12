// REAL POSTGRES: issue #514 / spec LEV-005 §1.3. The wired process (`main()`) outside development
// refuses a login that is a superuser, has BYPASSRLS, owns a table or is a member of the owner,
// with a fixed message and before a port exists; the runtime login (member of `levyrail_app`
// only) starts. Roles are cluster-wide: each is created here with a random suffix and dropped
// after the test database.
import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Db, withOrg } from "@levyrail/db";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { ROLE_REFUSED, WORKER_ROLE_REFUSED } from "../src/role-guard.js";
import { main } from "../src/main.js";

const base = {
  LEVYRAIL_API_KEY_PEPPER: Buffer.alloc(32, 0x5a).toString("base64"),
  LEVYRAIL_SESSION_SECRET: "s".repeat(40),
  LEVYRAIL_IP_HASH_KEY: "i".repeat(40),
  LEVYRAIL_TRUSTED_PROXY_HOPS: "0",
  PORT: "0",
};
const PASSWORD = "guard-test-password";

describePg("start-up refusal on a privileged database login (real Postgres)", () => {
  let pgdb: FreshPostgres;
  let dbName: string;
  let tag: string;
  const roles: string[] = [];
  const admin = (): Db => pgdb.admin;

  /** The URL of the test database for one login. */
  const urlFor = (role: string): string => {
    const u = new URL(process.env.DATABASE_URL ?? "");
    u.pathname = `/${dbName}`;
    u.username = role;
    u.password = PASSWORD;
    return u.toString();
  };
  const makeRole = async (name: string, attrs: string): Promise<string> => {
    const role = `lg_${tag}_${name}`;
    roles.push(role);
    await admin().execute(sql.raw(`create role ${role} login password '${PASSWORD}' ${attrs}`));
    return role;
  };
  /** A role nobody can log in as: only a login's membership of it matters. */
  const makeGroupRole = async (name: string, attrs: string): Promise<string> => {
    const role = `lg_${tag}_${name}`;
    roles.push(role);
    await admin().execute(sql.raw(`create role ${role} nologin ${attrs}`));
    return role;
  };
  const sessions = async (role: string): Promise<number> => {
    const r: unknown = await admin().execute(
      sql`select count(*)::int as n from pg_stat_activity where usename = ${role}`,
    );
    return (r as { rows: { n: number }[] }).rows[0]?.n ?? -1;
  };
  const prod = { LEVYRAIL_ENV: "production", LEVYRAIL_SIGNUPS_ENABLED: "false" };

  beforeAll(async () => {
    pgdb = await freshPostgres();
    tag = randomBytes(4).toString("hex");
    const r: unknown = await pgdb.admin.execute(sql`select current_database() as name`);
    dbName = (r as { rows: { name: string }[] }).rows[0]?.name ?? "";
  });
  afterAll(async () => {
    await pgdb.close(); // drops the database first: a role that owns nothing there can be dropped
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    for (const r of roles) await c.query(`drop role if exists ${r}`);
    await c.end();
  });

  const refused = async (env: Record<string, string>, role: string) => {
    const err = await main({ ...base, ...env }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(ROLE_REFUSED);
    // Nothing of the connection is in the message, and the pool was closed.
    for (const secret of [PASSWORD, role, dbName, "127.0.0.1", "localhost"])
      expect((err as Error).message).not.toContain(secret);
    await new Promise((r) => setTimeout(r, 300));
    expect(await sessions(role)).toBe(0);
  };

  it("production: a superuser login is refused before the app and the port exist", async () => {
    const role = await makeRole("super", "superuser");
    await refused({ ...prod, DATABASE_URL: urlFor(role) }, role);
  });

  it("production: a BYPASSRLS login is refused", async () => {
    const role = await makeRole("bypass", "bypassrls in role levyrail_app");
    await refused({ ...prod, DATABASE_URL: urlFor(role) }, role);
  });

  it("production: a login that owns a table of schema public is refused", async () => {
    const role = await makeRole("owner", "in role levyrail_app");
    await admin().execute(sql.raw(`alter table public.people owner to ${role}`));
    await refused({ ...prod, DATABASE_URL: urlFor(role) }, role);
  });

  it("production: a login that is a member of the role owning the tables is refused", async () => {
    const owner: unknown = await admin().execute(
      sql`select tableowner from pg_tables where schemaname = 'public' and tablename = 'organizations'`,
    );
    const ownerRole = (owner as { rows: { tableowner: string }[] }).rows[0]?.tableowner ?? "";
    expect(ownerRole).not.toBe("");
    const role = await makeRole("member", `in role levyrail_app, "${ownerRole}"`);
    await refused({ ...prod, DATABASE_URL: urlFor(role) }, role);
  });

  // Independent review (opus): the current role counts as well as the login.
  it("production: a plain login that is set to a BYPASSRLS role by the URL (options -c role=) is refused", async () => {
    const bypass = await makeGroupRole("rolex", "bypassrls");
    const role = await makeRole("switcher", `in role levyrail_app, ${bypass}`);
    const url = `${urlFor(role)}?options=${encodeURIComponent(`-c role=${bypass}`)}`;
    await refused({ ...prod, DATABASE_URL: url }, role);
  });

  it("production: a plain login that is a member of a BYPASSRLS or superuser role (it could SET ROLE into it) is refused", async () => {
    const bypass = await makeGroupRole("bypass_nologin", "bypassrls");
    const role = await makeRole("member_of_bypass", `in role levyrail_app, ${bypass}`);
    await refused({ ...prod, DATABASE_URL: urlFor(role) }, role);
    const sup = await makeGroupRole("super_nologin", "superuser");
    const role2 = await makeRole("member_of_super", `in role levyrail_app, ${sup}`);
    await refused({ ...prod, DATABASE_URL: urlFor(role2) }, role2);
  });

  it("production: membership without INHERIT in an ordinary table owner still counts (it can SET ROLE into it)", async () => {
    // An owner that is not a superuser, as on Render (levyrail_owner): otherwise the superuser
    // test of the privileged-role rule would catch the login instead of the owner rule.
    const owner = await makeGroupRole("tblowner", "");
    await admin().execute(sql.raw(`alter table public.budgets owner to ${owner}`));
    const role = await makeRole("noinherit", "in role levyrail_app");
    await admin().execute(sql.raw(`grant ${owner} to ${role} with inherit false`));
    await refused({ ...prod, DATABASE_URL: urlFor(role) }, role);
  });

  // ADR-015 §2.4 (migration 0107): only the worker may use a login that is a member of
  // `levyrail_worker`, which is itself a member of `levyrail_app`.
  it("production: a login that is a member of levyrail_worker, inheriting or not, is refused with the worker message", async () => {
    for (const [name, attrs] of [
      ["worker_member", "in role levyrail_worker"],
      ["worker_noinherit", "noinherit in role levyrail_worker, levyrail_app"],
    ] as const) {
      const role = await makeRole(name, attrs);
      const err = await main({ ...base, ...prod, DATABASE_URL: urlFor(role) }).catch(
        (e: unknown) => e,
      );
      expect(err, name).toBeInstanceOf(Error);
      expect((err as Error).message, name).toBe(WORKER_ROLE_REFUSED);
      for (const secret of [PASSWORD, role, dbName, "127.0.0.1", "localhost"])
        expect((err as Error).message).not.toContain(secret);
      await new Promise((r) => setTimeout(r, 300));
      expect(await sessions(role), name).toBe(0);
    }
  });

  it("production: the runtime login (member of levyrail_app only) starts, and RLS still separates two tenants", async () => {
    const role = await makeRole("runtime", "in role levyrail_app");
    const [a, b] = [await createOrg(admin(), "Org A"), await createOrg(admin(), "Org B")];
    const api = await main({ ...base, ...prod, DATABASE_URL: urlFor(role) });
    try {
      const session = await fetch(`http://127.0.0.1:${String(api.port)}/v1/session`);
      expect(session.status).toBe(401); // the route is live and counted as the runtime login
      expect(session.headers.get("RateLimit-Limit")).toBe("120");
    } finally {
      await api.close();
    }
    // The same login, as the API uses it: each tenant context sees only its own organisation.
    const pool = new pg.Pool({ connectionString: urlFor(role), max: 1 });
    // Idle clients are terminated when the test database is dropped; that is expected.
    pool.on("error", () => undefined);
    try {
      const db = drizzle(pool) as unknown as Db;
      const seen = async (org: string) =>
        withOrg(db, org, async (tx) => {
          const r: unknown = await tx.execute(sql`select id from organizations order by id`);
          return (r as { rows: { id: string }[] }).rows.map((x) => x.id);
        });
      expect(await seen(a)).toEqual([a]);
      expect(await seen(b)).toEqual([b]);
    } finally {
      await pool.end();
    }
  });

  it("development: a superuser URL still starts (the local database and the tests use one)", async () => {
    const api = await main({
      ...base,
      LEVYRAIL_ENV: "development",
      LEVYRAIL_SIGNUPS_ENABLED: "false",
      DATABASE_URL: pgdb.adminPool.options.connectionString ?? "",
    });
    await api.close();
  });

  describe("staging, sign-in on: the auth pool's own login gets the same tests", () => {
    const staging = {
      LEVYRAIL_ENV: "staging",
      LEVYRAIL_APP_ORIGIN: "https://staging.example.com",
      LEVYRAIL_EMAIL_PROVIDER: "fake",
      LEVYRAIL_HUMAN_CHECK: "fake",
    };

    it("a privileged DATABASE_URL_AUTH is refused although DATABASE_URL is fine", async () => {
      const app = await makeRole("stg_app", "in role levyrail_app");
      const auth = await makeRole("stg_auth_super", "superuser");
      await refused(
        { ...staging, DATABASE_URL: urlFor(app), DATABASE_URL_AUTH: urlFor(auth) },
        auth,
      );
      expect(await sessions(app)).toBe(0); // the app pool was closed too
    });

    it("a plain auth login (member of levyrail_auth only) starts", async () => {
      const app = await makeRole("stg_app2", "in role levyrail_app");
      const auth = await makeRole("stg_auth", "in role levyrail_auth");
      const api = await main({
        ...base,
        ...staging,
        DATABASE_URL: urlFor(app),
        DATABASE_URL_AUTH: urlFor(auth),
      });
      await api.close();
    });
  });
});

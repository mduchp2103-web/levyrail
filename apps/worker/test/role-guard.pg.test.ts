// REAL POSTGRES: issue #514 / spec LEV-005 §1.3, worker half. Outside development the wired
// process (`main()`) refuses a login that is a superuser, has BYPASSRLS, owns a table, is a
// member of the owner or of a privileged role, with a fixed message, before a job is claimed or
// a heartbeat written; the worker's login (member of `levyrail_worker` only) runs. Roles are
// cluster-wide: each is created with a random suffix and dropped after the test database.
import { randomBytes } from "node:crypto";
import { type AddressInfo, type Socket, createServer } from "node:net";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type Db, ROLE_REFUSED, organizations, withOrg } from "@levyrail/db";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { main, startupDiagnostic } from "../src/main.js";

const PASSWORD = "guard-test-password";
const SHA = "0123abc";

describePg("worker: start-up refusal on a privileged database login (real Postgres)", () => {
  let pgdb: FreshPostgres;
  let dbName: string;
  let tag: string;
  const roles: string[] = [];
  const admin = (): Db => pgdb.admin;

  const urlFor = (role: string): string => {
    const u = new URL(process.env.DATABASE_URL ?? "");
    u.pathname = `/${dbName}`;
    u.username = role;
    u.password = PASSWORD;
    return u.toString();
  };
  const makeRole = async (name: string, attrs: string, login = true): Promise<string> => {
    const role = `wg_${tag}_${name}`;
    roles.push(role);
    await admin().execute(
      sql.raw(
        login
          ? `create role ${role} login password '${PASSWORD}' ${attrs}`
          : `create role ${role} nologin ${attrs}`,
      ),
    );
    return role;
  };
  const count = async (q: ReturnType<typeof sql>): Promise<number> => {
    const r: unknown = await admin().execute(q);
    return (r as { rows: { n: number }[] }).rows[0]?.n ?? -1;
  };
  const sessions = (role: string) =>
    count(sql`select count(*)::int as n from pg_stat_activity where usename = ${role}`);
  const heartbeats = (id: string) =>
    count(sql`select count(*)::int as n from worker_heartbeats where worker_id = ${id}`);
  const env = (mode: string, url: string, id: string) => ({
    LEVYRAIL_ENV: mode,
    DATABASE_URL: url,
    LEVYRAIL_RELEASE_SHA: SHA,
    LEVYRAIL_WORKER_ID: id,
    LEVYRAIL_WORKER_POLL_MS: "50",
  });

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

  const refused = async (mode: string, url: string, role: string) => {
    const id = `refused-${role}`;
    const err = await main(env(mode, url, id)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(ROLE_REFUSED);
    // What the entry point prints is the fixed line; nothing of the connection is in it.
    const printed = startupDiagnostic(err);
    expect(printed).toBe(`RoleGuardError: ${ROLE_REFUSED}`);
    for (const secret of [PASSWORD, role, dbName, "127.0.0.1", "localhost"])
      expect(printed).not.toContain(secret);
    // No heartbeat was written, and the pool was closed.
    expect(await heartbeats(id)).toBe(0);
    await expect.poll(() => sessions(role), { timeout: 5_000, interval: 50 }).toBe(0);
  };

  /** Runs the worker until its first heartbeat is stored, then stops it as the host does. */
  const runsAndStops = async (mode: string, url: string, id: string) => {
    const running = main(env(mode, url, id));
    try {
      await expect.poll(() => heartbeats(id), { timeout: 10_000, interval: 50 }).toBe(1);
    } finally {
      process.emit("SIGTERM");
      await running;
    }
  };

  it.each(["production", "staging"])("%s: a superuser login is refused", async (mode) => {
    const role = await makeRole(`super_${mode}`, "superuser");
    await refused(mode, urlFor(role), role);
  });

  it("production: a BYPASSRLS login is refused", async () => {
    const role = await makeRole("bypass", "bypassrls in role levyrail_app");
    await refused("production", urlFor(role), role);
  });

  it("production: a login that owns a table of schema public is refused", async () => {
    const role = await makeRole("owner", "in role levyrail_app");
    await admin().execute(sql.raw(`alter table public.people owner to ${role}`));
    await refused("production", urlFor(role), role);
  });

  it("production: a member of the table owner is refused, also without INHERIT", async () => {
    // An owner that is not a superuser, as on Render: the owner rule itself must catch it.
    const owner = await makeRole("tblowner", "", false);
    await admin().execute(sql.raw(`alter table public.budgets owner to ${owner}`));
    const member = await makeRole("member", `in role levyrail_app, ${owner}`);
    await refused("production", urlFor(member), member);
    const noinherit = await makeRole("noinherit", "in role levyrail_app");
    await admin().execute(sql.raw(`grant ${owner} to ${noinherit} with inherit false`));
    await refused("production", urlFor(noinherit), noinherit);
  });

  it("production: a member of a BYPASSRLS or superuser role is refused (it could SET ROLE into it)", async () => {
    const bypass = await makeRole("bypass_group", "bypassrls", false);
    const a = await makeRole("member_of_bypass", `in role levyrail_app, ${bypass}`);
    await refused("production", urlFor(a), a);
    const sup = await makeRole("super_group", "superuser", false);
    const b = await makeRole("member_of_super", `in role levyrail_app, ${sup}`);
    await refused("production", urlFor(b), b);
  });

  it("production: a plain login whose URL sets a BYPASSRLS role (options -c role=) is refused", async () => {
    const bypass = await makeRole("rolex", "bypassrls", false);
    const role = await makeRole("switcher", `in role levyrail_app, ${bypass}`);
    const url = `${urlFor(role)}?options=${encodeURIComponent(`-c role=${bypass}`)}`;
    await refused("production", url, role);
  });

  it("production: the worker's runtime login (member of levyrail_worker only) runs, and RLS still separates two tenants", async () => {
    const role = await makeRole("runtime", "in role levyrail_worker");
    const [a, b] = [await createOrg(admin(), "Org A"), await createOrg(admin(), "Org B")];
    await runsAndStops("production", urlFor(role), "runtime-worker");
    // The login the worker ran as sees one tenant at a time, never both.
    const pool = new pg.Pool({ connectionString: urlFor(role), max: 1 });
    try {
      const db = drizzle(pool) as unknown as Db;
      for (const [mine, other] of [
        [a, b],
        [b, a],
      ] as const) {
        const seen = await withOrg(db, mine, (tx) =>
          tx.select({ id: organizations.id }).from(organizations),
        );
        expect(seen.map((r) => r.id)).toContain(mine);
        expect(seen.map((r) => r.id)).not.toContain(other);
      }
    } finally {
      await pool.end();
    }
  });

  // Independent review (opus) of #514: a database that accepts the connection and never speaks.
  it("production: SIGTERM while the test cannot run ends the worker at once, with no connection left waiting", async () => {
    const sockets = new Set<Socket>();
    const silent = createServer((s) => {
      sockets.add(s);
      s.resume(); // a socket nobody reads never sees the other side close
      s.on("close", () => sockets.delete(s));
      s.on("error", () => undefined);
    });
    await new Promise<void>((r) => {
      silent.listen(0, "127.0.0.1", r);
    });
    const port = (silent.address() as AddressInfo).port;
    const lines: string[] = [];
    const error = vi.spyOn(console, "error").mockImplementation((l: string) => void lines.push(l));
    try {
      const url = `postgres://someone:${PASSWORD}@127.0.0.1:${String(port)}/nothing`;
      const running = main(env("production", url, "silent-worker"));
      // The first try has given up (3 s) and its connection is gone; the worker waits to retry.
      await expect.poll(() => lines.length, { timeout: 8_000, interval: 50 }).toBe(1);
      await expect.poll(() => sockets.size, { timeout: 2_000, interval: 20 }).toBe(0);
      process.emit("SIGTERM");
      const ended = await Promise.race([
        running.then(() => "ended"),
        new Promise((r) => {
          setTimeout(() => {
            r("still running");
          }, 2_000);
        }),
      ]);
      expect(ended).toBe("ended");
      expect(lines).toEqual(["database role check could not run: no job is claimed until it can"]);
    } finally {
      error.mockRestore();
      for (const s of sockets) s.destroy();
      await new Promise((r) => silent.close(r));
    }
  }, 20_000);

  it("development: the same superuser login runs (local databases and tests use one)", async () => {
    const role = await makeRole("super_dev", "superuser");
    await runsAndStops("development", urlFor(role), "dev-worker");
  });
});

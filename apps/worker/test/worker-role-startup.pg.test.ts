// REAL POSTGRES: ADR-015 §2.4 (issue #689), worker half. Outside development the wired process
// (`main()`) starts only when its role in effect is `levyrail_worker` or inherits from it: the
// API's login (member of `levyrail_app` only) is refused with a fixed message before a job is
// claimed or a heartbeat written, and so is a member of the group that did not start in it. In
// development nothing is asked. Roles are cluster-wide: each has a random suffix and is dropped
// after the test database.
import { randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  type Db,
  ROLE_UNCHECKED,
  WORKER_ROLE_REQUIRED,
  organizations,
  withOrg,
} from "@levyrail/db";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { main, startupDiagnostic } from "../src/main.js";

const PASSWORD = "worker-role-test-password";

describePg("worker: start-up only as the worker's database role (real Postgres)", () => {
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
  /** A login; `after` runs with its name (the role default the migrate job sets, for one). */
  const makeLogin = async (name: string, attrs: string, after?: string): Promise<string> => {
    const role = `ww_${tag}_${name}`;
    roles.push(role);
    await admin().execute(sql.raw(`create role ${role} login password '${PASSWORD}' ${attrs}`));
    if (after !== undefined) await admin().execute(sql.raw(after.replaceAll("$ROLE", role)));
    return role;
  };
  /** The API's login as the migrate job makes it: NOINHERIT, starts as `levyrail_app`. */
  const apiLogin = (name: string) =>
    makeLogin(name, "noinherit in role levyrail_app", "alter role $ROLE set role = 'levyrail_app'");
  /** The worker's login as the migrate job makes it: NOINHERIT, starts as `levyrail_worker`. */
  const workerLogin = (name: string) =>
    makeLogin(
      name,
      "noinherit in role levyrail_worker",
      "alter role $ROLE set role = 'levyrail_worker'",
    );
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
    LEVYRAIL_RELEASE_SHA: "0123abc",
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
    expect((err as Error).name).toBe("RoleGuardError");
    expect((err as Error).message).toBe(WORKER_ROLE_REQUIRED);
    // What the entry point prints is the fixed line; nothing of the connection is in it.
    const printed = startupDiagnostic(err);
    expect(printed).toBe(`RoleGuardError: ${WORKER_ROLE_REQUIRED}`);
    for (const secret of [PASSWORD, role, dbName, "127.0.0.1", "localhost"])
      expect(printed).not.toContain(secret);
    // No heartbeat was written (the loop, which claims jobs, never started); the pool is closed.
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

  it.each(["production", "staging"])(
    "%s: the API's login (levyrail_app, not levyrail_worker) is refused before the loop starts",
    async (mode) => {
      const role = await apiLogin(`api_${mode}`);
      await refused(mode, urlFor(role), role);
    },
  );

  it("production: a plain member of levyrail_app with INHERIT is refused as well", async () => {
    const role = await makeLogin("api_inherit", "in role levyrail_app");
    await refused("production", urlFor(role), role);
  });

  it("production: a NOINHERIT member of levyrail_worker that did not start in it is refused", async () => {
    // Member of both groups, starts as levyrail_app: it passes every privilege test, could
    // SET ROLE into the worker's group, and still cannot call record_verification as it runs.
    const role = await makeLogin(
      "member_only",
      "noinherit in role levyrail_app, levyrail_worker",
      "alter role $ROLE set role = 'levyrail_app'",
    );
    await refused("production", urlFor(role), role);
  });

  it("production: a login of no group is refused", async () => {
    const role = await makeLogin("nobody", "");
    await refused("production", urlFor(role), role);
  });

  it.each(["production", "staging"])(
    "%s: the worker's login runs, and RLS still separates two tenants",
    async (mode) => {
      const role = await workerLogin(`worker_${mode}`);
      const [a, b] = [await createOrg(admin(), "Org A"), await createOrg(admin(), "Org B")];
      await runsAndStops(mode, urlFor(role), `worker-${mode}`);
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
    },
  );

  it("production: an API login whose URL sets the worker's role (options -c role=) never gets a session", async () => {
    // Not a member: PostgreSQL refuses the start-up setting itself, so no connection of this URL
    // is ever made. The runtime-login wait (before awaitWorkerRole) is what holds this case: it
    // cannot ask, claims nothing and ends when stopped. This pins that the URL cannot be used to
    // borrow the worker's role; the refusal of awaitWorkerRole is tested by the cases above.
    const role = await apiLogin("api_switch");
    const url = `${urlFor(role)}?options=${encodeURIComponent("-c role=levyrail_worker")}`;
    const id = "switch-worker";
    const lines: string[] = [];
    const error = vi.spyOn(console, "error").mockImplementation((l: string) => void lines.push(l));
    try {
      const running = main(env("production", url, id));
      await expect.poll(() => lines.length, { timeout: 8_000, interval: 50 }).toBe(1);
      expect(await sessions(role)).toBe(0);
      process.emit("SIGTERM");
      await running;
      expect(lines).toEqual([`${ROLE_UNCHECKED}: no job is claimed until it can`]);
      expect(await heartbeats(id)).toBe(0);
    } finally {
      error.mockRestore();
    }
  });

  it("development: nothing is asked; a login refused in production starts as the worker's role", async () => {
    const role = await makeLogin(
      "dev_member",
      "noinherit in role levyrail_app, levyrail_worker",
      "alter role $ROLE set role = 'levyrail_app'",
    );
    await runsAndStops("development", urlFor(role), "dev-worker");
  });
});

// C4 adversarial cases for the migration job (LEV-005 §1.3, PRs #209/#210). The job runs as a
// non-superuser owner with CREATEROLE, as on managed PostgreSQL. Each case checks that a wrong
// configuration or a pre-existing role is refused BEFORE anything is changed, and that the role a
// release runs on can never act with more than levyrail_app's rights. No tenant rows except the
// two orgs of the last case; real PostgreSQL 17.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadMigrateConfig } from "../../apps/migrate/src/config.js";
import { runMigrations } from "../../apps/migrate/src/main.js";

const admin = process.env.DATABASE_URL;
const sfx = randomBytes(5).toString("hex");
const db = `c4_migrate_${sfx}`;
const owner = `c4_own_${sfx}`;
const rt = `c4_rt_${sfx}`;
const other = `c4_other_${sfx}`;
const wk = `c4_wk_${sfx}`;
const OWNER_PW = `own-${randomBytes(12).toString("hex")}`;
const RT_PW = `rt-${randomBytes(12).toString("hex")}`;
const OTHER_PW = `ot-${randomBytes(12).toString("hex")}`;
const WK_PW = `wk-${randomBytes(12).toString("hex")}`;
const url = (user: string, password: string, database = db) => {
  const u = new URL(admin ?? "postgres://x@localhost/x");
  u.pathname = `/${database}`;
  u.username = user;
  u.password = password;
  return u.toString();
};
async function on<T>(conn: string, f: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: conn });
  await c.connect();
  try {
    return await f(c);
  } finally {
    await c.end();
  }
}
const asAdmin = <T>(f: (c: pg.Client) => Promise<T>) => on(admin ?? "", f);
const canLogIn = (user: string, password: string) =>
  on(url(user, password), () => Promise.resolve(true)).catch(() => false);
const env = (over: Record<string, string | undefined> = {}) =>
  loadMigrateConfig({
    LEVYRAIL_ENV: "production",
    MIGRATION_DATABASE_URL: url(owner, OWNER_PW),
    LEVYRAIL_RUNTIME_ROLE: rt,
    LEVYRAIL_RUNTIME_ROLE_PASSWORD: RT_PW,
    LEVYRAIL_WORKER_RUNTIME_ROLE: wk,
    LEVYRAIL_WORKER_RUNTIME_ROLE_PASSWORD: WK_PW,
    ...over,
  });

describe.skipIf(admin === undefined)("migration job — C4 adversarial cases", () => {
  beforeAll(async () => {
    await asAdmin(async (c) => {
      await c.query(
        `do $$ begin begin create role levyrail_app nologin; exception when duplicate_object or unique_violation then null; end; end $$`,
      );
      await c.query(`create role ${owner} login createrole password '${OWNER_PW}'`);
      await c.query(`grant levyrail_app to ${owner} with admin option`);
      // The group is cluster-wide once any database has 0107; an owner that did not make it
      // needs ADMIN on it to make the worker login.
      await c.query(
        `do $$ begin if exists (select 1 from pg_roles where rolname = 'levyrail_worker') then execute format('grant levyrail_worker to %I with admin option', '${owner}'); end if; end $$`,
      );
      await c.query(`create database ${db} owner ${owner}`);
      // A role that already exists in the cluster for something else, and owns an object.
      await c.query(`create role ${other} login password '${OTHER_PW}'`);
      await c.query(`grant create on database ${db} to ${other}`);
    });
    await on(url(other, OTHER_PW), (c) => c.query(`create schema ${other}_s`));
    await runMigrations(env());
  }, 120_000);
  afterAll(async () => {
    await asAdmin(async (c) => {
      await c.query(`drop database if exists ${db} with (force)`);
      for (const r of [wk, rt, other, owner]) await c.query(`drop role if exists ${r}`);
    });
  });

  it("1. naming the owner itself as the runtime role is refused and changes nothing about the owner", async () => {
    await expect(runMigrations(env({ LEVYRAIL_RUNTIME_ROLE: owner }))).rejects.toThrow();
    expect(await canLogIn(owner, OWNER_PW)).toBe(true);
    expect(await canLogIn(owner, RT_PW)).toBe(false);
    const s = await asAdmin((c) =>
      c.query<{ n: number }>(
        `select count(*)::int n from pg_db_role_setting s join pg_roles r on r.oid = s.setrole where r.rolname = $1`,
        [owner],
      ),
    );
    expect(s.rows[0]?.n).toBe(0);
    const member = await asAdmin((c) =>
      c.query<{ rolinherit: boolean }>(`select r.rolinherit from pg_roles r where r.rolname = $1`, [
        owner,
      ]),
    );
    expect(member.rows[0]?.rolinherit).toBe(true);
  }, 120_000);

  it("2. an existing unrelated role that owns objects is refused before its password is touched", async () => {
    await expect(runMigrations(env({ LEVYRAIL_RUNTIME_ROLE: other }))).rejects.toThrow();
    expect(await canLogIn(other, OTHER_PW)).toBe(true);
    expect(await canLogIn(other, RT_PW)).toBe(false);
  }, 120_000);

  it("3. a direct table grant to the runtime role fails the job (it would apply after SET ROLE NONE)", async () => {
    await on(url(owner, OWNER_PW), (c) => c.query(`grant delete on organizations to ${rt}`));
    try {
      await expect(
        runMigrations(env({ LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined })),
      ).rejects.toThrow();
    } finally {
      await on(url(owner, OWNER_PW), (c) => c.query(`revoke delete on organizations from ${rt}`));
    }
    await runMigrations(env({ LEVYRAIL_RUNTIME_ROLE_PASSWORD: undefined }));
  }, 120_000);

  it("4. two jobs at once both succeed and apply each migration once", async () => {
    const [a, b] = await Promise.all([runMigrations(env()), runMigrations(env())]);
    expect(a).toEqual(b);
    const r = await on(url(owner, OWNER_PW), (c) =>
      c.query<{ n: number; d: number }>(
        "select count(*)::int n, count(distinct hash)::int d from drizzle.__drizzle_migrations",
      ),
    );
    expect(r.rows[0]?.n).toBe(r.rows[0]?.d);
  }, 120_000);

  it("5. the runtime role cannot set app.org_id to see two orgs at once, nor read without it", async () => {
    const ids = await on(url(owner, OWNER_PW), async (c) =>
      (
        await c.query<{ id: string }>(
          "insert into organizations (id, kind, name) values (gen_random_uuid(), 'platform', 'A'), (gen_random_uuid(), 'platform', 'B') returning id",
        )
      ).rows.map((x) => x.id),
    );
    await on(url(rt, RT_PW), async (c) => {
      expect((await c.query("select 1 from organizations")).rowCount).toBe(0);
      for (const value of [`${ids[0] ?? ""},${ids[1] ?? ""}`, "*", "%"]) {
        await c.query("begin");
        const seen = await c
          .query("select set_config('app.org_id', $1, true)", [value])
          .then(() => c.query("select id from organizations"))
          .then(
            (r) => r.rowCount ?? 0,
            () => 0,
          );
        await c.query("rollback");
        expect([value, seen]).toEqual([value, 0]);
      }
    });
  }, 120_000);
});

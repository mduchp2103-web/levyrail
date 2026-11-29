// REAL POSTGRES: migration 0029 (issue #191 slice B1; ADR-005 §2.5, §2.10). Two tenants.
// rate_limit_buckets holds no tenant data; org_daily_usage is per org.
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  orgDailyUsage,
  rateLimitHit,
  takeActionQuota,
  users,
  withOrg,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("rate limits and the daily action quota (0029, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let auth: Db;
  let authPool: pg.Pool;
  let A: string;
  let B: string;
  let n = 0;
  const bucket = (cls = "ip") => `${cls}:test-${String(++n)}`;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    authPool = new pg.Pool({ ...pgx.adminPool.options, max: 5 });
    authPool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(authPool, { schema });
    A = await createOrg(pgx.admin, "A");
    B = await createOrg(pgx.admin, "B");
  });
  afterAll(async () => {
    await authPool.end();
    await pgx.close();
  });

  it("counts hits in a window: allowed up to the limit, then refused, with remaining and reset", async () => {
    const b = bucket();
    const hits = [];
    for (let i = 0; i < 5; i++) hits.push(await rateLimitHit(app, b, 60, 3));
    expect(hits.map((h) => [h.allowed, h.remaining])).toEqual([
      [true, 2],
      [true, 1],
      [true, 0],
      [false, 0],
      [false, 0],
    ]);
    expect(new Set(hits.map((h) => h.limit))).toEqual(new Set([3]));
    // The reset is the end of the current minute on the database clock.
    const [now] = await queryRows<{ t: string }>(pgx.admin, sql`select clock_timestamp() as t`);
    const reset = hits[0]?.resetAt.getTime() ?? 0;
    expect(reset % 60_000).toBe(0);
    expect(reset - new Date(now?.t ?? 0).getTime()).toBeGreaterThan(-1_000);
    expect(reset - new Date(now?.t ?? 0).getTime()).toBeLessThanOrEqual(60_000);
  });

  it("fifty concurrent hits at a limit of twenty: exactly twenty allowed", async () => {
    const b = bucket("key");
    const hits = await Promise.all(
      Array.from({ length: 50 }, () => rateLimitHit(app, b, 3600, 20)),
    );
    expect(hits.filter((h) => h.allowed)).toHaveLength(20);
    const [row] = await queryRows<{ count: number }>(
      pgx.admin,
      sql`select count from rate_limit_buckets where bucket = ${b}`,
    );
    expect(row?.count).toBe(50);
  });

  it("buckets are independent, a new window starts at zero, and the counter needs no tenant", async () => {
    const one = bucket();
    const two = bucket();
    for (let i = 0; i < 3; i++) await rateLimitHit(app, one, 60, 2);
    expect((await rateLimitHit(app, two, 60, 2)).allowed).toBe(true);
    // The window of `one` is moved into the past: the next hit opens a new one.
    await pgx.admin.execute(
      sql`update rate_limit_buckets set window_start = window_start - interval '1 hour' where bucket = ${one}`,
    );
    expect(await rateLimitHit(app, one, 60, 2)).toMatchObject({ allowed: true, remaining: 1 });
    // With no tenant (before authentication) and inside any tenant session: one shared counter.
    const shared = bucket();
    expect((await rateLimitHit(app, shared, 60, 2)).remaining).toBe(1);
    expect((await withOrg(app, A, (tx) => rateLimitHit(tx, shared, 60, 2))).remaining).toBe(0);
    expect((await withOrg(app, B, (tx) => rateLimitHit(tx, shared, 60, 2))).allowed).toBe(false);
    // The auth role keeps exactly its sign-in functions (ADR-005a §2.2): it cannot count hits.
    await expectDbError(rateLimitHit(auth, shared, 60, 2), /permission denied for function/);
  });

  it("no runtime role reaches rate_limit_buckets directly; bad arguments and names are refused", async () => {
    for (const db of [app, auth])
      for (const q of [
        sql`select * from rate_limit_buckets`,
        sql`insert into rate_limit_buckets (bucket, window_start, count) values ('ip:x', now(), 1)`,
        sql`update rate_limit_buckets set count = 1`,
        sql`delete from rate_limit_buckets`,
      ])
        await expectDbError(db.execute(q), /permission denied/);
    for (const [b, w, m] of [
      ["ip:x", 0, 1],
      ["ip:x", 86_401, 1],
      ["ip:x", 60, 0],
    ] as const)
      await expectDbError(rateLimitHit(app, b, w, m), /invalid argument/);
    for (const b of [
      "no-class",
      "IP:x",
      "ip:",
      "ip:has space",
      "ip:1.2.3.4/x",
      `ip:${"a".repeat(161)}`,
      "",
    ])
      await expectDbError(rateLimitHit(app, b, 60, 1), /bucket_format/);
    // A counter at the integer maximum stays there instead of failing the request.
    const full = bucket();
    await rateLimitHit(app, full, 86_400, 1);
    await pgx.admin.execute(
      sql`update rate_limit_buckets set count = 2147483647 where bucket = ${full}`,
    );
    expect(await rateLimitHit(app, full, 86_400, 1)).toMatchObject({
      allowed: false,
      remaining: 0,
    });
  });

  it("the quota is per org and per UTC day, from the session and the database clock", async () => {
    for (let i = 0; i < 3; i++)
      expect(await withOrg(app, A, (tx) => takeActionQuota(tx, 3))).toBe(true);
    expect(await withOrg(app, A, (tx) => takeActionQuota(tx, 3))).toBe(false);
    // B is untouched by A's usage.
    expect(await withOrg(app, B, (tx) => takeActionQuota(tx, 1))).toBe(true);
    expect(await withOrg(app, B, (tx) => takeActionQuota(tx, 1))).toBe(false);
    // Each tenant reads only its own row.
    const seen = async (org: string) =>
      (await withOrg(app, org, (tx) => tx.select().from(orgDailyUsage))).map((r) => [
        r.orgId,
        r.actions,
      ]);
    expect(await seen(A)).toEqual([[A, 3]]);
    expect(await seen(B)).toEqual([[B, 1]]);
    const [today] = await queryRows<{ d: string }>(
      pgx.admin,
      sql`select (clock_timestamp() at time zone 'UTC')::date::text as d`,
    );
    const days = await queryRows<{ day: string }>(
      pgx.admin,
      sql`select distinct day::text from org_daily_usage`,
    );
    expect(days).toEqual([{ day: today?.d }]);
    // Yesterday's count does not carry over.
    const C = await createOrg(pgx.admin, "C");
    await pgx.admin.execute(
      sql`insert into org_daily_usage (org_id, day, actions)
          values (${C}, (clock_timestamp() at time zone 'UTC')::date - 1, 100)`,
    );
    expect(await withOrg(app, C, (tx) => takeActionQuota(tx, 1))).toBe(true);
  });

  it("thirty concurrent proposals with ten units left: exactly ten pass", async () => {
    const org = await createOrg(pgx.admin, "Burst");
    const results = await Promise.all(
      Array.from({ length: 30 }, () => withOrg(app, org, (tx) => takeActionQuota(tx, 10))),
    );
    expect(results.filter(Boolean)).toHaveLength(10);
    const [row] = await queryRows<{ actions: number }>(
      pgx.admin,
      sql`select actions from org_daily_usage where org_id = ${org}`,
    );
    expect(row?.actions).toBe(10);
  });

  it("a proposal that rolls back gives its unit back; a limit of zero admits nothing", async () => {
    const org = await createOrg(pgx.admin, "Rollback");
    await expect(
      withOrg(app, org, async (tx) => {
        expect(await takeActionQuota(tx, 1)).toBe(true);
        // The rest of the propose transaction fails (a refused body, a replay, over budget).
        await tx.insert(users).values({ orgId: B, displayName: "not mine" });
      }),
    ).rejects.toThrow();
    expect(await withOrg(app, org, (tx) => takeActionQuota(tx, 1))).toBe(true);
    expect(await withOrg(app, org, (tx) => takeActionQuota(tx, 1))).toBe(false);
    const zero = await createOrg(pgx.admin, "Zero");
    expect(await withOrg(app, zero, (tx) => takeActionQuota(tx, 0))).toBe(false);
    await expectDbError(
      withOrg(app, zero, (tx) => takeActionQuota(tx, -1)),
      /invalid argument/,
    );
  });

  it("a tenant cannot write the usage table, take quota for another org, or take it without an org", async () => {
    for (const q of [
      sql`insert into org_daily_usage (org_id, day, actions) values (${A}, current_date + 1, 0)`,
      sql`update org_daily_usage set actions = 0`,
      sql`delete from org_daily_usage`,
    ])
      await expectDbError(
        withOrg(app, A, (tx) => tx.execute(q)),
        /permission denied/,
      );
    // The function has no org argument: A's session can only spend A's units.
    const before = await queryRows<{ actions: number }>(
      pgx.admin,
      sql`select actions from org_daily_usage where org_id = ${B}`,
    );
    await withOrg(app, A, (tx) => takeActionQuota(tx, 1_000));
    expect(
      await queryRows<{ actions: number }>(
        pgx.admin,
        sql`select actions from org_daily_usage where org_id = ${B}`,
      ),
    ).toEqual(before);
    await expectDbError(takeActionQuota(app, 5), /no organization in this session/);
    // The auth role has no business with the quota.
    await expectDbError(takeActionQuota(auth, 5), /permission denied for function/);
    await expectDbError(auth.execute(sql`select * from org_daily_usage`), /permission denied/);
  });

  it("the functions are executable by the reviewed roles only", async () => {
    const fns = await queryRows<{ name: string; grantees: string[] }>(
      pgx.admin,
      sql`select p.proname as name,
                 array(select coalesce(r.rolname, 'PUBLIC') from aclexplode(p.proacl) a
                       left join pg_roles r on r.oid = a.grantee
                       where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner order by 1)::text[] as grantees
          from pg_proc p where p.proname in ('rate_limit_hit', 'take_action_quota') order by 1`,
    );
    expect(fns).toEqual([
      { name: "rate_limit_hit", grantees: ["levyrail_app"] },
      { name: "take_action_quota", grantees: ["levyrail_app"] },
    ]);
  });
});

// REAL POSTGRES: migration 0029 (issue #191 slice B1; ADR-005 §2.5, §2.10). Two tenants.
// rate_limit_buckets holds no tenant data; org_daily_usage is per org.
import { createHash } from "node:crypto";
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
  /** A bucket id has the shape of a hash or of a uuid; nothing else is storable. */
  const bucket = (cls = "ip") =>
    cls === "key"
      ? `key:00000000-0000-7000-8000-${String(++n).padStart(12, "0")}`
      : `${cls}:${createHash("sha256").update(String(++n)).digest("hex")}`;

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
    // The window is the minute of the database clock. Five hits that straddle its end are counted
    // in two windows, so do not start in the last ten seconds of a minute: wait for the next one.
    await pgx.admin.execute(
      sql`select pg_sleep(case when extract(second from clock_timestamp()) >= 50
                               then 61 - extract(second from clock_timestamp()) else 0 end)`,
    );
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
    // One counter whoever asks: it holds no tenant data and is hit before authentication.
    const shared = bucket();
    expect((await rateLimitHit(app, shared, 60, 2)).remaining).toBe(1);
    expect((await rateLimitHit(app, shared, 60, 2)).remaining).toBe(0);
    expect((await rateLimitHit(app, shared, 60, 2)).allowed).toBe(false);
    // The auth role keeps exactly its sign-in functions (ADR-005a §2.2): it cannot count hits.
    await expectDbError(rateLimitHit(auth, shared, 60, 2), /permission denied for function/);
  });

  it("one bucket name with two window lengths is two counters, also when their windows start together", async () => {
    // ADR-005 §2.5 has one class with two windows (per address: 3 per hour and 10 per day);
    // every hour and every day they start at the same instant.
    const b = bucket("email");
    for (let i = 0; i < 3; i++) expect((await rateLimitHit(app, b, 3600, 3)).allowed).toBe(true);
    expect((await rateLimitHit(app, b, 3600, 3)).allowed).toBe(false);
    // Make the hour window start where today's day window starts, as at 00:00 UTC.
    await pgx.admin.execute(
      sql`update rate_limit_buckets
          set window_start = date_trunc('day', clock_timestamp() at time zone 'UTC') at time zone 'UTC'
          where bucket = ${b}`,
    );
    const day = await rateLimitHit(app, b, 86_400, 10);
    expect(day).toMatchObject({ allowed: true, remaining: 9 });
    const stored = await queryRows<{ window_seconds: number; count: number }>(
      pgx.admin,
      sql`select window_seconds, count from rate_limit_buckets where bucket = ${b} order by 1`,
    );
    expect(stored).toEqual([
      { window_seconds: 3600, count: 4 },
      { window_seconds: 86_400, count: 1 },
    ]);
  });

  it("why a hit is made on the pool, never inside a transaction: a rollback uncounts it and its lock blocks others", async () => {
    const b = bucket();
    const holder = await pgx.adminPool.connect();
    try {
      await holder.query("begin");
      await holder.query("set local role levyrail_app");
      await holder.query("select * from rate_limit_hit($1, 60, 5)", [b]);
      // Another request on the same bucket waits for that transaction.
      const waiter = await pgx.adminPool.connect();
      try {
        await waiter.query("set lock_timeout = 300");
        await expect(waiter.query("select * from rate_limit_hit($1, 60, 5)", [b])).rejects.toThrow(
          /lock timeout/,
        );
      } finally {
        await waiter.query("reset lock_timeout");
        waiter.release();
      }
      await holder.query("rollback");
    } finally {
      holder.release();
    }
    // The rolled-back hit was never counted.
    expect((await rateLimitHit(app, b, 60, 5)).remaining).toBe(4);
  });

  it("no runtime role reaches rate_limit_buckets directly; bad arguments and names are refused", async () => {
    for (const db of [app, auth])
      for (const q of [
        sql`select * from rate_limit_buckets`,
        sql`insert into rate_limit_buckets (bucket, window_seconds, window_start, count) values (${`ip:${"b".repeat(64)}`}, 60, now(), 1)`,
        sql`update rate_limit_buckets set count = 1`,
        sql`delete from rate_limit_buckets`,
      ])
        await expectDbError(db.execute(q), /permission denied/);
    const valid = bucket();
    for (const [b, w, m] of [
      [valid, 0, 1],
      [valid, 86_401, 1],
      [valid, 60, 0],
    ] as const)
      await expectDbError(rateLimitHit(app, b, w, m), /invalid argument/);
    const hash = "a".repeat(64);
    for (const b of [
      "no-class",
      `IP:${hash}`,
      "ip:",
      "ip:has space",
      // Never an address or another readable id in clear (ADR-005 §2.5, §2.8).
      "ip:203.0.113.7",
      "ip:2001:db8::1",
      "email:alice.example.com",
      "key:not-a-uuid",
      `ip:${"a".repeat(63)}`,
      `ip:${"A".repeat(64)}`,
      "",
    ])
      await expectDbError(rateLimitHit(app, b, 60, 1), /bucket_format/);
    // A hash-shaped id and a uuid are the two accepted shapes, for any class name.
    expect((await rateLimitHit(app, `ip_public:${hash}`, 60, 1)).allowed).toBe(true);
    expect(
      (await rateLimitHit(app, "session:00000000-0000-7000-8000-00000000abcd", 60, 1)).allowed,
    ).toBe(true);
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

  it("a unit taken inside a savepoint goes back with it; one taken before it is kept (where the propose code must call)", async () => {
    const org = await createOrg(pgx.admin, "Savepoint");
    const used = async () =>
      (
        await queryRows<{ actions: number }>(
          pgx.admin,
          sql`select actions from org_daily_usage where org_id = ${org}`,
        )
      )[0]?.actions ?? 0;
    // As the propose code will do: quota and the action insert in one nested transaction; a
    // raced replay (unique violation) rolls the savepoint back and the unit with it.
    await withOrg(app, org, async (tx) => {
      await tx
        .transaction(async (inner) => {
          expect(await takeActionQuota(inner, 5)).toBe(true);
          throw new Error("unique violation: a concurrent replay created the action");
        })
        .catch(() => undefined);
    });
    expect(await used()).toBe(0);
    // Taken before the savepoint, the unit survives the savepoint's rollback: a replay would pay.
    await withOrg(app, org, async (tx) => {
      expect(await takeActionQuota(tx, 5)).toBe(true);
      await tx.transaction(() => Promise.reject(new Error("replay"))).catch(() => undefined);
    });
    expect(await used()).toBe(1);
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

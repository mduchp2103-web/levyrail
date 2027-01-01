// REAL POSTGRES: ADR-005 §20 (R7-6). One ceiling on the sign-in mails of a UTC day, in three steps:
// an address without an account to 50 %, a known one from a new network to 80 %, a returning one to
// 100 %. People and tokens have no org_id; the two tenants are two people, each with an account of
// their own, asked for from two networks.
import { createHash, randomBytes } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type Db, createMagicLink, createMagicLinkCapped } from "../src/index.js";
import * as schema from "../src/schema.js";
import { delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const net = (name: string) => hex(`network:${name}`);

describePg("the day's ceiling on sign-in mails (ADR-005 §20, real Postgres)", () => {
  let pgx: FreshPostgres;
  let pool: pg.Pool;
  let auth: Db;
  let n = 0;
  const admin = <T>(q: SQL) => queryRows<T>(pgx.admin, q);
  const A = { email: "ann@example.com", home: net("ann-home") };
  const B = { email: "bob@example.com", home: net("bob-home") };

  const link = (email: string, ipHmac: string) => ({
    email,
    ipHmac,
    tokenHash: hex(randomBytes(32).toString("hex")),
    ttlSeconds: 900,
    maxLive: 3,
    codeHmac: randomBytes(32),
  });
  /** READ COMMITTED transaction of the auth role, as the route opens it. */
  const ask = (email: string, ipHmac: string, perDay: number | null) =>
    auth.transaction((tx) => createMagicLinkCapped(tx, link(email, ipHmac), perDay), {
      isolationLevel: "read committed",
    });
  const stranger = (perDay: number | null) => {
    n += 1;
    return ask(`stranger-${String(n)}@example.net`, net(`s-${String(n)}`), perDay);
  };
  /** The day's count as it is, or set to `to`. */
  const count = async () =>
    (
      await admin<{ count: number }>(
        sql`select count from rate_limit_buckets where bucket like 'sign_in_mail:%'
              and window_start = date_trunc('day', now(), 'UTC')`,
      )
    )[0]?.count ?? null;
  const setCount = (to: number) =>
    admin(sql`insert into rate_limit_buckets (bucket, window_seconds, window_start, count)
      values (${`sign_in_mail:${"0".repeat(64)}`}, 86400, date_trunc('day', now(), 'UTC'), ${to})
      on conflict (bucket, window_seconds, window_start) do update set count = excluded.count`);
  const liveLinks = async (email: string) =>
    await admin<{ hash: string; code: boolean }>(
      sql`select token_hash as hash, code_hmac is not null as code from magic_link_tokens
           where email = ${email} order by created_at`,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    pool = new pg.Pool({ ...pgx.adminPool.options, max: 30 });
    pool.on("connect", (client) => {
      void client.query("set role levyrail_auth");
    });
    auth = drizzle(pool, { schema });
    for (const [name, who] of [
      ["McA", A],
      ["McB", B],
    ] as const) {
      const t = await delegatedTenant(pgx, name, 1_000_000n);
      await admin(sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${who.email}) returning id),
        u as (insert into users (id, org_id, display_name, person_id)
              select gen_random_uuid(), ${t.org}::uuid, 'Owner', p.id from p returning id, org_id, person_id)
        insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
        select gen_random_uuid(), u.org_id, u.id, u.person_id, ${hex(name)}, ${who.home},
               now() - interval '29 days', now() - interval '29 days' + interval '8 hours' from u`);
    }
  });
  beforeEach(async () => {
    await admin(sql`delete from rate_limit_buckets`);
    await admin(sql`delete from magic_link_tokens`);
  });
  afterAll(async () => {
    await pool.end();
    await pgx.close();
  });

  it("(a) strangers stop at half, and people with an account still get a mail", async () => {
    const got = [];
    for (let i = 0; i < 7; i++) got.push(await stranger(10));
    expect(got.map((r) => r.created)).toEqual([true, true, true, true, true, false, false]);
    expect(got.map((r) => r.mailsToday)).toEqual([1, 2, 3, 4, 5, 5, 5]);
    expect(await ask(A.email, net("cafe"), 10)).toEqual({ created: true, mailsToday: 6 });
    expect(await ask(B.email, B.home, 10)).toEqual({ created: true, mailsToday: 7 });
  });

  it("(b) at 80 % a new network is refused, and only the person's own network goes on, to N", async () => {
    await setCount(8);
    expect((await ask(A.email, net("cafe"), 10)).created).toBe(false);
    // B's own network is no returning network for A
    expect((await ask(A.email, B.home, 10)).created).toBe(false);
    expect(await ask(A.email, A.home, 10)).toEqual({ created: true, mailsToday: 9 });
    expect(await ask(B.email, B.home, 10)).toEqual({ created: true, mailsToday: 10 });
    expect(await ask(B.email, B.home, 10)).toEqual({ created: false, mailsToday: 10 });
    expect(await count()).toBe(10);
  });

  it("a sign-in older than 30 days, and a deleted person, do not count as known", async () => {
    const old = net("ann-old");
    await admin(sql`insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
      select gen_random_uuid(), s.org_id, s.user_id, s.person_id, ${hex("old")}, ${old},
             now() - interval '31 days', now() - interval '31 days' + interval '8 hours'
        from sessions s where s.ip_hmac = ${A.home}`);
    await setCount(8);
    expect((await ask(A.email, old, 10)).created).toBe(false);
    await admin(sql`update people set deleted_at = now() where email = ${A.email}`);
    await setCount(5);
    expect((await ask(A.email, A.home, 10)).created).toBe(false);
    await admin(sql`update people set deleted_at = null where email = ${A.email}`);
    expect((await ask(A.email, A.home, 10)).created).toBe(true);
  });

  it("(d) fifty requests at once do not pass a step, and the count is the number of tokens", async () => {
    const got = await Promise.all(Array.from({ length: 50 }, () => stranger(40)));
    expect(got.filter((r) => r.created)).toHaveLength(20);
    expect(await count()).toBe(20);
    expect(await admin(sql`select count(*)::int as n from magic_link_tokens`)).toEqual([{ n: 20 }]);
  });

  it("(e) the next UTC day is free: only the day's own row is counted", async () => {
    await setCount(10);
    expect((await ask(A.email, A.home, 10)).created).toBe(false);
    await admin(sql`update rate_limit_buckets set window_start = window_start - interval '1 day'`);
    expect(await ask(A.email, A.home, 10)).toEqual({ created: true, mailsToday: 1 });
  });

  it("(f) a refusal by the ceiling voids no link and no code, and writes no token", async () => {
    expect((await ask(A.email, net("cafe"), 10)).created).toBe(true);
    const before = await liveLinks(A.email);
    expect(before.map((r) => r.code)).toEqual([true]);
    await setCount(8);
    expect((await ask(A.email, net("cafe"), 10)).created).toBe(false);
    expect(await liveLinks(A.email)).toEqual(before);
  });

  it("the address' own limits come first and take nothing from the day", async () => {
    for (let i = 0; i < 3; i++) await ask(A.email, A.home, 100);
    expect(await ask(A.email, A.home, 100)).toEqual({ created: false, mailsToday: null });
    expect(await count()).toBe(3);
  });

  it("a token that is rolled back gives its place back", async () => {
    await expect(
      auth.transaction(async (tx) => {
        await createMagicLinkCapped(tx, link(A.email, A.home), 10);
        throw new Error("stop");
      }),
    ).rejects.toThrow("stop");
    expect(await count()).toBeNull();
  });

  it("(g) without a ceiling nothing is counted or refused, by the new call and by the old one", async () => {
    await setCount(1_000_000);
    expect(await stranger(null)).toEqual({ created: true, mailsToday: null });
    expect(await createMagicLink(auth, link(B.email, net("cafe")))).toBe(true);
    expect(await count()).toBe(1_000_000);
  });

  it("a step below one mail is closed, and a ceiling below one is an error", async () => {
    expect(await stranger(1)).toEqual({ created: false, mailsToday: 0 });
    expect(await ask(A.email, A.home, 1)).toEqual({ created: true, mailsToday: 1 });
    await expectDbError(ask(A.email, A.home, 0), /create_magic_link: invalid argument/);
  });

  it("a busy count gives up after 2 s as a busy address does (55P03), and nothing is written", async () => {
    await setCount(1);
    const holder = await pgx.adminPool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from rate_limit_buckets for update");
      await expectDbError(stranger(10), /lock timeout/);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(await count()).toBe(1);
    expect(await admin(sql`select 1 from magic_link_tokens`)).toEqual([]);
  });

  it("no other function can write the day's count: rate_limit_hit refuses its name", async () => {
    const hit = (bucket: string) =>
      pgx.app.execute(sql`select * from rate_limit_hit(${bucket}, 86400, 1)`);
    await expectDbError(hit(`sign_in_mail:${"0".repeat(64)}`), /rate_limit_hit: invalid argument/);
    expect(await count()).toBeNull();
    // any other name still counts
    await hit(`magic_ip:${"0".repeat(64)}`);
  });

  it("once a step is reached, a refusal does not wait for the row", async () => {
    await setCount(5);
    const holder = await pgx.adminPool.connect();
    try {
      await holder.query("begin");
      await holder.query("select 1 from rate_limit_buckets for update");
      expect(await stranger(10)).toEqual({ created: false, mailsToday: 5 });
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });

  it("only the auth role may call it", async () => {
    for (const db of [pgx.app, pgx.worker])
      await expectDbError(
        createMagicLinkCapped(db, link(A.email, A.home), 10),
        /permission denied/,
      );
  });
});

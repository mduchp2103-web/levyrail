// REAL POSTGRES: `POST /public/plan-reservations` (ADR-022 §4, spec §6.6c, §5 item 10). The route runs
// as in production: counters and `reserve_plan` through the tenant pool (`levyrail_app`), which can
// execute `reserve_plan` and cannot read the table. Two-tenant data: N/A, a reservation is not
// tenant data (ADR-022 §2.7); the two sides that must not affect each other are two client addresses
// and two e-mail addresses. What is proved: the same `202 {}` for a new and a known address; the row
// keeps its first values; the three limits fire; no bucket key holds an address; no answer or log
// line echoes the address, the IP or the token; CORS names the web origin only; a missing check is 503.
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../../packages/db/test/pg.js";
import { type HumanCheck, fakeHumanCheck } from "../../src/auth/human-check.js";
import { keyedHash } from "../../src/auth/identity.js";
import {
  RESERVATION_EMAIL_PER_DAY,
  RESERVATION_GLOBAL_PER_DAY,
  RESERVATION_IP_PER_HOUR,
  registerPlanReservationRoute,
} from "../../src/routes/plan-reservations.js";
import { awaitSafeWindow } from "./window-guard.js";

const KEY = "k".repeat(32);
const ORIGIN = "https://app.example.com";
const TOKEN = "fake-human-token";
const URL_ = "/public/plan-reservations";
const ipOf = (n: number) => `203.0.${String(Math.floor(n / 250))}.${String((n % 250) + 1)}`;

describePg("POST /public/plan-reservations (real Postgres)", () => {
  let pgx: FreshPostgres;
  const logged: string[] = [];
  const logger = {
    error: (m: string, e?: unknown) => {
      logged.push(m + (e === undefined ? "" : " [with an error object]"));
    },
  };
  const checked: { token: string; ip: string; action: string | undefined }[] = [];
  const build = (humanCheck: HumanCheck | null, hitTimeoutMs?: number): Hono => {
    const a = new Hono();
    registerPlanReservationRoute(a, {
      db: pgx.app,
      humanCheck,
      appOrigin: ORIGIN,
      ipHashKey: KEY,
      // one proxy hop: the client address is the last entry of X-Forwarded-For
      trustedProxyHops: 1,
      logger,
      ...(hitTimeoutMs === undefined ? {} : { hitTimeoutMs }),
    });
    return a;
  };
  let main: Hono;
  const body = (over: Record<string, unknown> = {}) => ({
    email: "someone@example.com",
    plan: "plan_1",
    clients: 3,
    consent: true,
    consent_text_version: "plan-reservation-v1",
    human_check: TOKEN,
    ...over,
  });
  const post = (a: Hono, b: unknown, headers: Record<string, string> = {}, ip = "198.51.100.1") =>
    a.request(URL_, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": ip, ...headers },
      body: typeof b === "string" ? b : JSON.stringify(b),
    });
  type Row = Record<string, unknown>;
  const rows = (email?: string): Promise<Row[]> =>
    queryRows<Row>(
      pgx.admin,
      email === undefined
        ? sql`select email, plan, clients, consent_text_version, consented_at, created_at from plan_reservations order by email, plan`
        : sql`select email, plan, clients, consent_text_version, consented_at, created_at from plan_reservations where email = ${email} order by plan`,
    );
  const one = async (query: ReturnType<typeof sql>): Promise<number> =>
    Number((await queryRows<{ n: string | number }>(pgx.admin, query))[0]?.n ?? 0);

  beforeAll(async () => {
    pgx = await freshPostgres();
    // The windows of `rate_limit_hit` are the clock hour and the UTC day of the database: close to the
    // end of either, wait it out so a run does not see its counts start again.
    const left = await one(
      sql`select least(3600 - (extract(epoch from clock_timestamp())::bigint % 3600), 86400 - (extract(epoch from clock_timestamp())::bigint % 86400))::int as n`,
    );
    if (left <= 60) await new Promise((done) => setTimeout(done, (left + 1) * 1000));
    main = build({
      verify: (t, i, action) => {
        checked.push({ token: t, ip: i, action });
        return fakeHumanCheck().verify(t, i);
      },
    });
  }, 150_000);
  afterAll(async () => {
    await pgx.close();
  });

  it("answers the same 202 {} for a new and for a known address, and keeps the first row's values", async () => {
    const first = await post(main, body({ email: "  Someone@Example.COM " }), {}, ipOf(1));
    const second = await post(main, body({ clients: 9 }), {}, ipOf(2));
    expect([first.status, second.status]).toEqual([202, 202]);
    expect(await first.text()).toBe("{}");
    expect(await second.text()).toBe("{}");
    expect([...first.headers].sort()).toEqual([...second.headers].sort());
    const stored = await rows("someone@example.com");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      email: "someone@example.com",
      plan: "plan_1",
      clients: 3,
      consent_text_version: "plan-reservation-v1",
    });
    expect(String(stored[0]?.consented_at)).toMatch(/^\d{4}-\d{2}-\d{2}/);
    // a second plan of the same address is a second row; a second address is a second person
    expect((await post(main, body({ plan: "plan_2" }), {}, ipOf(3))).status).toBe(202);
    expect((await post(main, body({ email: "other@example.com" }), {}, ipOf(4))).status).toBe(202);
    expect((await rows()).map((r) => `${String(r.email)}/${String(r.plan)}`)).toEqual([
      "other@example.com/plan_1",
      "someone@example.com/plan_1",
      "someone@example.com/plan_2",
    ]);
  });

  it("asks the human check for the reservation's own action, with the client address", async () => {
    checked.length = 0;
    await post(main, body({ email: "action@example.com" }), {}, ipOf(5));
    expect(checked).toEqual([{ token: TOKEN, ip: ipOf(5), action: "plan_reservation" }]);
  });

  it("refuses a bad body with a 400 that echoes nothing, and stores nothing", async () => {
    const before = (await rows()).length;
    const addr = "echo.check@example.com";
    const bad: [string, unknown, Record<string, string>?][] = [
      ["a missing human check", { ...body({ email: addr }), human_check: undefined }],
      ["an unknown plan", body({ email: addr, plan: "plan_9" })],
      ["a missing consent", { ...body({ email: addr }), consent: undefined }],
      ["consent false", body({ email: addr, consent: false })],
      ["an unknown consent text", body({ email: addr, consent_text_version: "nope" })],
      ["clients 0", body({ email: addr, clients: 0 })],
      ["clients 1001", body({ email: addr, clients: 1001 })],
      ["clients 1.5", body({ email: addr, clients: 1.5 })],
      ["an unknown field (a tenant)", body({ email: addr, org_id: "x" })],
      ["a bad address", body({ email: "no-at-sign" })],
      ["not JSON", "{oops", {}],
      ["an array", "[1]", {}],
      [
        "another content type",
        JSON.stringify(body({ email: addr })),
        { "Content-Type": "text/plain" },
      ],
      ["a credential", body({ email: addr }), { Authorization: "Bearer lr_x" }],
      ["a body over 4 KiB", body({ email: addr, human_check: "x".repeat(5000) })],
    ];
    for (const [name, b, headers] of bad) {
      const res = await post(main, b, headers ?? {}, ipOf(6));
      const text = await res.text();
      expect(res.status, name).toBe(400);
      expect(res.headers.get("cache-control"), name).toBe("no-store");
      expect(text, name).not.toContain(addr);
      expect(text, name).not.toContain("@");
      expect(text, name).not.toMatch(/stack|node_modules|at \S+ \(/);
      expect(JSON.parse(text), name).toMatchObject({ status: 400, code: "validation_failed" });
    }
    expect((await rows()).length).toBe(before);
  });

  it("a failed human check is 400 turnstile_failed, stores nothing, and does not use the address's limit", async () => {
    const before = (await rows()).length;
    const res = await post(
      main,
      body({ email: "bot@example.com", human_check: "wrong" }),
      {},
      ipOf(7),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "turnstile_failed", retryable: false });
    expect((await rows()).length).toBe(before);
    // the address still has all its attempts left
    for (let i = 0; i < RESERVATION_EMAIL_PER_DAY; i++)
      expect((await post(main, body({ email: "bot@example.com" }), {}, ipOf(8 + i))).status).toBe(
        202,
      );
  });

  it("limits one client address to five attempts an hour, with a Retry-After, and leaves another address alone", async () => {
    const ip = ipOf(20);
    await awaitSafeWindow();
    for (let i = 0; i < RESERVATION_IP_PER_HOUR; i++)
      expect((await post(main, body({ email: `ip${String(i)}@example.com` }), {}, ip)).status).toBe(
        202,
      );
    const over = await post(main, body({ email: "ip-over@example.com" }), {}, ip);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await rows("ip-over@example.com")).length).toBe(0);
    expect((await post(main, body({ email: "ip-other@example.com" }), {}, ipOf(21))).status).toBe(
      202,
    );
  });

  it("limits one e-mail address to three attempts a day, whatever the spelling, repeats included", async () => {
    await awaitSafeWindow();
    for (let i = 0; i < RESERVATION_EMAIL_PER_DAY; i++)
      expect(
        (
          await post(
            main,
            body({ email: i % 2 === 0 ? "rep@example.com" : " REP@example.com" }),
            {},
            ipOf(30 + i),
          )
        ).status,
      ).toBe(202);
    const over = await post(main, body({ email: "rep@example.com" }), {}, ipOf(40));
    expect(over.status).toBe(429);
    expect(over.headers.get("retry-after")).not.toBeNull();
  });

  it("answers 503 with Retry-After when the daily ceiling of attempts is reached, the same for a known and a new address", async () => {
    // one more attempt than the ceiling leaves room for, from distinct addresses and distinct clients
    await awaitSafeWindow();
    const used = await one(
      sql`select coalesce(sum(count), 0)::int as n from rate_limit_buckets where bucket like 'plan_global:%'`,
    );
    for (let i = used; i < RESERVATION_GLOBAL_PER_DAY; i++) {
      const res = await post(
        main,
        body({ email: `fill${String(i)}@example.com` }),
        {},
        ipOf(1000 + i),
      );
      if (res.status !== 202)
        throw new Error(`attempt ${String(i)} answered ${String(res.status)}`);
    }
    const known = await post(main, body({ email: "fill0@example.com" }), {}, ipOf(5000));
    const fresh = await post(main, body({ email: "brand-new@example.com" }), {}, ipOf(5001));
    for (const res of [known, fresh]) {
      expect(res.status).toBe(503);
      const wait = Number(res.headers.get("retry-after"));
      expect(wait).toBeGreaterThan(0);
      expect(wait).toBeLessThanOrEqual(86_400);
    }
    expect(await known.text()).toBe(await fresh.text());
    expect((await rows("brand-new@example.com")).length).toBe(0);
  }, 120_000);

  it("no rate-limit bucket holds an address, a client address or a token", async () => {
    const found = await queryRows<{ bucket: string }>(
      pgx.admin,
      sql`select bucket from rate_limit_buckets where bucket like 'plan\_%'`,
    );
    const r = { rows: found };
    expect(r.rows.length).toBeGreaterThan(50);
    for (const { bucket } of r.rows)
      expect(bucket).toMatch(/^plan_(ip|email|global):[0-9a-f]{64}$/);
    const all = r.rows.map((x) => x.bucket).join("\n");
    expect(all).not.toMatch(/@|203\.0\.|198\.51\./);
    expect(all).not.toContain(TOKEN);
  });

  it("names the web origin only, never a wildcard, and no-store, on every answer; a preflight allows POST with Content-Type", async () => {
    const ok = await post(main, body({ email: "cors@example.com" }), {}, ipOf(60));
    const bad = await post(main, "{oops", {}, ipOf(61));
    const over = await post(main, body({ email: "cors2@example.com" }), {}, ipOf(20));
    for (const res of [ok, bad, over]) {
      expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
      expect(res.headers.get("vary")).toContain("Origin");
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    const pre = await main.request(URL_, { method: "OPTIONS" });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(pre.headers.get("access-control-allow-methods")).toBe("POST");
    expect(pre.headers.get("access-control-allow-headers")).toBe("Content-Type");
  });

  it("answers 503 with a Retry-After, and stores and counts nothing, while the human check is not configured", async () => {
    const off = build(null);
    const before = (await rows()).length;
    const buckets = () => one(sql`select count(*) as n from rate_limit_buckets`);
    const counted = await buckets();
    const res = await post(off, body({ email: "off@example.com" }));
    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await rows()).length).toBe(before);
    expect(await buckets()).toBe(counted);
  });

  it("a counter that cannot be written is a 503 with nothing stored, never an allowed request", async () => {
    logged.length = 0;
    const addr = "nocounter@example.com";
    const fresh = build(fakeHumanCheck());
    await pgx.admin.execute(
      sql`revoke execute on function rate_limit_hit(text, integer, integer) from levyrail_app`,
    );
    try {
      const res = await post(fresh, body({ email: addr }), {}, ipOf(80));
      expect(res.status).toBe(503);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally {
      await pgx.admin.execute(
        sql`grant execute on function rate_limit_hit(text, integer, integer) to levyrail_app`,
      );
    }
    expect(logged).toEqual(["plan reservation: rate-limit counter unavailable"]);
    expect((await rows(addr)).length).toBe(0);
  });

  it("counts the per-client limit before the human check: a flood of failing checks stops at five calls to the provider", async () => {
    const calls: string[] = [];
    const fresh = build({
      verify: (t) => {
        calls.push(t);
        return Promise.resolve(false);
      },
    });
    const statuses: number[] = [];
    await awaitSafeWindow();
    for (let i = 0; i < RESERVATION_IP_PER_HOUR + 2; i++)
      statuses.push(
        (
          await post(
            fresh,
            body({ email: `flood${String(i)}@example.com`, human_check: "bad" }),
            {},
            ipOf(90),
          )
        ).status,
      );
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429, 429]);
    expect(calls).toHaveLength(RESERVATION_IP_PER_HOUR);
  });

  it("a database that refuses reserve_plan is a 503 and the log line names no address, client or token", async () => {
    logged.length = 0;
    const addr = "refused@example.com";
    // the ceiling test filled today's global bucket: start from an empty one, on a new instance
    // (an instance remembers a refusal until its window ends)
    await pgx.admin.execute(sql`delete from rate_limit_buckets where bucket like 'plan_global:%'`);
    const fresh = build(fakeHumanCheck());
    await pgx.admin.execute(
      sql`revoke execute on function reserve_plan(text, text, integer, boolean, text) from levyrail_app`,
    );
    try {
      const res = await post(fresh, body({ email: addr }), {}, ipOf(70));
      const text = await res.text();
      expect(res.status).toBe(503);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(text).not.toContain(addr);
    } finally {
      await pgx.admin.execute(
        sql`grant execute on function reserve_plan(text, text, integer, boolean, text) to levyrail_app`,
      );
    }
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^plan reservation: the database refused \(\w+\)$/);
    expect(logged.join("\n")).not.toMatch(/@|203\.0\.|fake-human/);
    expect((await rows(addr)).length).toBe(0);
  });

  // --- the branches after the first counter (C9 review of 3e0243f9): each is red with that branch
  // removed (a counter answer "error" or "late", or an unknown client address, treated as allowed).
  const clearGlobal = () =>
    pgx.admin.execute(sql`delete from rate_limit_buckets where bucket like 'plan_global:%'`);

  /** Makes every insert into a bucket whose name starts with `prefix` fail, or wait `sleep` seconds. */
  async function breakBuckets<T>(prefix: string, sleep: number | null, run: () => Promise<T>) {
    const action =
      sleep === null ? "raise exception 'broken counter';" : `perform pg_sleep(${String(sleep)});`;
    await pgx.admin.execute(
      sql.raw(
        `create function plan_test_break() returns trigger language plpgsql as $f$ begin if new.bucket like '${prefix}:%' then ${action} end if; return new; end $f$`,
      ),
    );
    await pgx.admin.execute(
      sql`create trigger plan_test_break before insert on rate_limit_buckets for each row execute function plan_test_break()`,
    );
    try {
      return await run();
    } finally {
      if (sleep !== null) await new Promise((r) => setTimeout(r, sleep * 1000 + 200));
      await pgx.admin.execute(sql`drop trigger plan_test_break on rate_limit_buckets`);
      await pgx.admin.execute(sql`drop function plan_test_break()`);
    }
  }

  it.each([
    ["per-address counter fails", "plan_email", null, 110],
    ["daily-ceiling counter fails", "plan_global", null, 111],
    ["per-address counter is slower than its budget", "plan_email", 0.6, 112],
    ["daily-ceiling counter is slower than its budget", "plan_global", 0.6, 113],
    ["per-client counter is slower than its budget", "plan_ip", 0.6, 114],
  ] as const)("is a 503 with nothing stored when the %s", async (_name, prefix, sleep, n) => {
    logged.length = 0;
    await clearGlobal();
    const addr = `broken${String(n)}@example.com`;
    const fresh = build(fakeHumanCheck(), 150);
    const res = await breakBuckets(prefix, sleep, async () =>
      post(fresh, body({ email: addr }), {}, ipOf(n)),
    );
    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(logged).toEqual(["plan reservation: rate-limit counter unavailable"]);
    expect((await rows(addr)).length).toBe(0);
  });

  it("is a 503 with nothing stored when the client address cannot be established", async () => {
    logged.length = 0;
    const addr = "noaddress@example.com";
    const fresh = build(fakeHumanCheck());
    const res = await fresh.request(URL_, {
      method: "POST",
      headers: { "Content-Type": "application/json" }, // no X-Forwarded-For behind one trusted hop
      body: JSON.stringify(body({ email: addr })),
    });
    expect(res.status).toBe(503);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(logged).toEqual(["plan reservation: client address unavailable"]);
    expect((await rows(addr)).length).toBe(0);
  });

  it("counts a repeat of one known address toward the daily ceiling, so the ceiling answers before the per-address limit (ADR-022 §5 item 10)", async () => {
    await clearGlobal();
    await awaitSafeWindow();
    const day = new Date().toISOString().slice(0, 10);
    const bucket = `plan_global:${keyedHash(KEY, "global", `plan-reservations:${day}`)}`;
    // 499 of the 500 attempts are used; one known address then repeats
    await pgx.admin.execute(
      sql`select rate_limit_hit(${bucket}, 86400, ${RESERVATION_GLOBAL_PER_DAY}) from generate_series(1, ${RESERVATION_GLOBAL_PER_DAY - 1})`,
    );
    const fresh = build(fakeHumanCheck());
    const statuses: number[] = [];
    for (let i = 0; i < RESERVATION_EMAIL_PER_DAY + 1; i++)
      statuses.push(
        (await post(fresh, body({ email: "repeat@example.com" }), {}, ipOf(120 + i))).status,
      );
    // the first attempt is the 500th and is stored; the repeats are over the ceiling, not over the
    // per-address limit (which would answer 429 on the fourth)
    expect(statuses).toEqual([202, 503, 503, 503]);
    expect((await rows("repeat@example.com")).length).toBe(1);
  });
});

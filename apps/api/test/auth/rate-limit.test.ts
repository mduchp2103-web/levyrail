// ADR-005 §2.5 and §5.7: the per-IP limit, stored in the database. PGlite with all migrations.
// Two tenants and two sites (the harness): a limited IP is refused before any key is looked up,
// and one client's flood does not touch another client.
import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ipSubject } from "../../src/auth/rate-limit.js";
import { createApp } from "../../src/index.js";
import { PEPPER, T0, setupActions } from "../actions-harness.js";
import { awaitSafeWindow } from "./window-guard.js";

let t: Awaited<ReturnType<typeof setupActions>>;
let logged: string[];
beforeEach(async () => {
  t = await setupActions();
  logged = [];
  await awaitSafeWindow();
});
afterEach(async () => {
  await t.client.close();
});

const KEY = "k".repeat(32);
const appWith = (db: Db, over: Record<string, unknown> = {}) =>
  createApp({
    db,
    apiKey: { pepper: PEPPER },
    now: () => T0,
    logger: { error: () => undefined },
    rateLimit: {
      ipHashKey: KEY,
      ipPerMinute: 3,
      trustedProxyHops: 1,
      logger: { error: (m: string) => logged.push(m) },
      ...over,
    },
  });
const get = (
  a: ReturnType<typeof appWith>,
  ip: string | undefined,
  path = "/v1/nothing",
  key?: string,
) =>
  a.request(path, {
    headers: {
      ...(ip === undefined ? {} : { "X-Forwarded-For": ip }),
      ...(key === undefined ? {} : { Authorization: `Bearer ${key}` }),
    },
  });
const buckets = async () => {
  const r: unknown = await t.db.execute(
    sql`select bucket, "count" as hits from rate_limit_buckets`,
  );
  return (r as { rows: { bucket: string; hits: number }[] }).rows;
};

describe("per-IP rate limit", () => {
  it("allows up to the limit with RateLimit headers, then 429 rate_limited with Retry-After", async () => {
    const a = appWith(t.db);
    const seen: (string | null)[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await get(a, "203.0.113.7");
      expect(res.status).toBe(404); // the route does not exist; the request was let through
      expect(res.headers.get("RateLimit-Limit")).toBe("3");
      seen.push(res.headers.get("RateLimit-Remaining"));
    }
    expect(seen).toEqual(["2", "1", "0"]);
    const refused = await get(a, "203.0.113.7");
    expect(refused.status).toBe(429);
    const body = (await refused.json()) as { code: string; retryable: boolean };
    expect([body.code, body.retryable]).toEqual(["rate_limited", true]);
    const retry = Number(refused.headers.get("Retry-After"));
    expect(retry).toBeGreaterThanOrEqual(1); // never "retry now" while the window is closed
    expect(retry).toBeLessThanOrEqual(60);
    expect(refused.headers.get("RateLimit-Remaining")).toBe("0");
  });

  it("the refusal comes before any key lookup and before the route", async () => {
    const a = appWith(t.db);
    const key = await t.agentKey(t.A);
    const path = `/v1/actions/01900000-0000-7000-8000-000000000000`;
    for (let i = 0; i < 3; i++) expect((await get(a, "203.0.113.7", path, key)).status).toBe(404);
    // A valid key and a wrong key are refused alike: authentication was never reached.
    expect((await get(a, "203.0.113.7", path, key)).status).toBe(429);
    expect((await get(a, "203.0.113.7", path, "wrong")).status).toBe(429);
    // Another client, with tenant B's key, is not affected.
    expect((await get(a, "198.51.100.9", path, await t.agentKey(t.B))).status).toBe(404);
  });

  it("the counter is in the database: a second API instance shares it, a restart keeps it", async () => {
    const first = appWith(t.db);
    for (let i = 0; i < 3; i++) await get(first, "203.0.113.7");
    const second = appWith(t.db); // another replica, or the same service after a restart
    expect((await get(second, "203.0.113.7")).status).toBe(429);
  });

  it("stores no address in clear, and a spoofed left entry of X-Forwarded-For changes nothing", async () => {
    const a = appWith(t.db);
    await get(a, "6.6.6.6, 203.0.113.7");
    await get(a, "7.7.7.7, 203.0.113.7");
    await get(a, "203.0.113.7");
    const rows = await buckets();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hits).toBe(3);
    expect(rows[0]?.bucket).toMatch(/^ip:[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toMatch(/203\.0\.113\.7|6\.6\.6\.6/);
    expect((await get(a, "8.8.8.8, 203.0.113.7")).status).toBe(429);
  });

  it("IPv6 is counted per /64; an IPv4-mapped address is its IPv4 client", async () => {
    expect(ipSubject("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(ipSubject("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipSubject("::1")).toBe("0:0:0:0::/64");
    expect(ipSubject("203.0.113.7")).toBe("203.0.113.7");
    const a = appWith(t.db);
    await get(a, "2001:db8:1:2::1");
    await get(a, "2001:db8:1:2:ffff:ffff:ffff:ffff");
    await get(a, "2001:DB8:1:2:0:0:0:9");
    expect((await get(a, "2001:db8:1:2::abcd")).status).toBe(429);
    expect((await get(a, "2001:db8:1:3::1")).status).toBe(404); // the next /64
    await get(a, "::ffff:198.51.100.9");
    await get(a, "198.51.100.9");
    await get(a, "198.51.100.9");
    expect((await get(a, "::ffff:198.51.100.9")).status).toBe(429);
  });

  it("fails closed: no client address, or a counter that cannot be written → 503, never let through", async () => {
    const a = appWith(t.db);
    const noAddress = await get(a, undefined);
    expect(noAddress.status).toBe(503);
    expect(((await noAddress.json()) as { code: string }).code).toBe("service_unavailable");
    const broken = {
      execute: () => Promise.reject(new Error("connect postgres://u:pw-canary@db/x")),
    } as unknown as Db;
    const res = await get(appWith(broken), "203.0.113.7");
    expect(res.status).toBe(503);
    expect(await res.text()).not.toMatch(/canary|postgres/);
    expect(logged.join()).toMatch(/client address unavailable.*counter unavailable/);
    expect(logged.join()).not.toMatch(/canary/);
  });

  it("covers /public too; /health and /ready are not counted", async () => {
    const a = appWith(t.db, { publicIpPerMinute: 3 });
    for (let i = 0; i < 3; i++) await get(a, "203.0.113.7", "/public/receipts/x");
    expect((await get(a, "203.0.113.7", "/public/receipts/x")).status).toBe(429);
    for (let i = 0; i < 5; i++) {
      expect((await get(a, "203.0.113.7", "/health")).status).toBe(200);
      expect((await get(a, "203.0.113.7", "/ready")).status).toBe(200);
    }
  });

  // Independent review (opus) at 72cef01.
  it("Retry-After is at least 1 and at most the window, whatever clock the app was given", async () => {
    for (const clock of [
      () => new Date("2020-01-01T00:00:00Z"),
      () => new Date("2040-01-01T00:00:00Z"),
    ]) {
      const a = appWith(t.db, { clock, ipPerMinute: 1 });
      const ip = clock().getUTCFullYear() === 2020 ? "203.0.113.20" : "203.0.113.40";
      await get(a, ip);
      const refused = await get(a, ip);
      expect(refused.status).toBe(429);
      const retry = Number(refused.headers.get("Retry-After"));
      expect(retry).toBeGreaterThanOrEqual(1);
      expect(retry).toBeLessThanOrEqual(60);
      expect(Number(refused.headers.get("RateLimit-Reset"))).toBeLessThanOrEqual(60);
    }
  });

  it("a route answering with an immutable Response still gets its answer, not a 500", async () => {
    const a = appWith(t.db);
    a.get("/v1/redirect-probe", () => Response.redirect("https://example.com/", 302));
    const res = await get(a, "203.0.113.7", "/v1/redirect-probe");
    expect(res.status).toBe(302);
    expect(res.headers.get("RateLimit-Limit")).toBe("3");
  });

  it("a counter slower than its budget is 503 and the route does not run afterwards", async () => {
    let routeRan = 0;
    const slow = {
      execute: (q: unknown) =>
        new Promise((resolve, reject) => {
          setTimeout(() => {
            (t.db as unknown as { execute: (q: unknown) => Promise<unknown> })
              .execute(q)
              .then(resolve, reject);
          }, 150);
        }),
    } as unknown as Db;
    const a = appWith(slow, { hitTimeoutMs: 30 });
    a.post("/v1/side-effect-probe", (c) => {
      routeRan += 1;
      return c.json({});
    });
    const res = await a.request("/v1/side-effect-probe", {
      method: "POST",
      headers: { "X-Forwarded-For": "203.0.113.7" },
    });
    expect(res.status).toBe(503);
    await new Promise((r) => setTimeout(r, 300));
    expect(routeRan).toBe(0);
  });

  it("refuses nonsense settings when it is built, instead of answering 503 to everyone", () => {
    for (const over of [
      { ipPerMinute: 0 },
      { ipPerMinute: -1 },
      { ipPerMinute: 1.5 },
      { ipPerMinute: Number.NaN },
      { publicIpPerMinute: 0 },
      { trustedProxyHops: -1 },
      { trustedProxyHops: 1.5 },
      { trustedProxyHops: Number.NaN },
      { hitTimeoutMs: 0 },
    ])
      expect(() => appWith(t.db, over)).toThrow(RangeError);
  });

  it("/public has its own, lower limit and its own counter (ADR-005 §2.5)", async () => {
    const a = appWith(t.db, { ipPerMinute: 3, publicIpPerMinute: 2 });
    await get(a, "203.0.113.7", "/public/receipts/x");
    await get(a, "203.0.113.7", "/public/receipts/x");
    expect((await get(a, "203.0.113.7", "/public/receipts/x")).status).toBe(429);
    // The /v1 counter of the same client is untouched.
    expect((await get(a, "203.0.113.7")).status).toBe(404);
    expect((await buckets()).map((b) => b.bucket.split(":")[0]).sort()).toEqual([
      "ip",
      "ip_public",
    ]);
  });

  // C6 review of #275: a client over its limit must not cost a database write per request.
  it("a flood from one IP is refused from memory after the first refusal; another client still gets through", async () => {
    let writes = 0;
    const real = t.db as unknown as { execute: (q: unknown) => Promise<unknown> };
    const counting = {
      execute: (q: unknown) => {
        writes += 1;
        return real.execute(q);
      },
    } as unknown as Db;
    const a = appWith(counting, { ipPerMinute: 3 });
    const flood = await Promise.all(
      Array.from({ length: 60 }, () => Promise.resolve(get(a, "203.0.113.7"))),
    );
    const statuses = flood.map((r) => r.status);
    expect(statuses.filter((x) => x === 404)).toHaveLength(3); // exactly the limit got through
    expect(statuses.filter((x) => x === 429)).toHaveLength(57);
    expect(writes).toBeLessThanOrEqual(4); // the limit, plus the one hit that was refused
    // The first request after the flood may be the one the database refuses (and is remembered);
    // from then on a refused client costs no database work at all.
    expect((await get(a, "203.0.113.7")).status).toBe(429);
    expect(writes).toBeLessThanOrEqual(4);
    const before = writes;
    for (let i = 0; i < 20; i++) expect((await get(a, "203.0.113.7")).status).toBe(429);
    expect(writes).toBe(before);
    const refused = await get(a, "203.0.113.7");
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(refused.headers.get("RateLimit-Remaining")).toBe("0");
    // Another client is counted normally and reaches its route.
    expect((await get(a, "198.51.100.9")).status).toBe(404);
    expect(writes).toBe(before + 1);
  });

  it("the memory only refuses what the database refused, and forgets at the end of the window", async () => {
    let now = new Date();
    const a = appWith(t.db, { ipPerMinute: 1, clock: () => now });
    expect((await get(a, "203.0.113.7")).status).toBe(404);
    expect((await get(a, "203.0.113.7")).status).toBe(429);
    // After the window the memory entry is gone and the database decides again. (The database
    // window is real time, so the answer may be either; what matters is that it was asked.)
    now = new Date(now.getTime() + 61_000);
    const r: unknown = await t.db.execute(
      sql`select sum("count")::int as n from rate_limit_buckets`,
    );
    const beforeHits = (r as { rows: { n: number }[] }).rows[0]?.n ?? 0;
    await get(a, "203.0.113.7");
    const r2: unknown = await t.db.execute(
      sql`select sum("count")::int as n from rate_limit_buckets`,
    );
    expect((r2 as { rows: { n: number }[] }).rows[0]?.n).toBe(beforeHits + 1);
  });

  it("refuses to be built with a weak hash key; without the dependency nothing is counted", async () => {
    expect(() => appWith(t.db, { ipHashKey: "short" })).toThrow(/LEVYRAIL_IP_HASH_KEY/);
    for (let i = 0; i < 10; i++) expect((await t.app.request("/v1/nothing")).status).toBe(404);
    expect(await buckets()).toHaveLength(0);
  });
});

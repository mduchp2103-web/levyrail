// ADR-005 §2.5 and §5.7: the per-IP limit, stored in the database. PGlite with all migrations.
// Two tenants and two sites (the harness): a limited IP is refused before any key is looked up,
// and one client's flood does not touch another client.
import type { Db } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ipSubject } from "../../src/auth/rate-limit.js";
import { createApp } from "../../src/index.js";
import { PEPPER, T0, setupActions } from "../actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
let logged: string[];
beforeEach(async () => {
  t = await setupActions();
  logged = [];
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
    expect(retry).toBeGreaterThanOrEqual(0);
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
    const a = appWith(t.db);
    for (let i = 0; i < 3; i++) await get(a, "203.0.113.7", "/public/receipts/x");
    expect((await get(a, "203.0.113.7", "/public/receipts/x")).status).toBe(429);
    for (let i = 0; i < 5; i++) {
      expect((await get(a, "203.0.113.7", "/health")).status).toBe(200);
      expect((await get(a, "203.0.113.7", "/ready")).status).toBe(200);
    }
  });

  it("refuses to be built with a weak hash key; without the dependency nothing is counted", async () => {
    expect(() => appWith(t.db, { ipHashKey: "short" })).toThrow(/LEVYRAIL_IP_HASH_KEY/);
    for (let i = 0; i < 10; i++) expect((await t.app.request("/v1/nothing")).status).toBe(404);
    expect(await buckets()).toHaveLength(0);
  });
});

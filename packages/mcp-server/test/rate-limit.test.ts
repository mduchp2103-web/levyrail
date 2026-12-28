// The rate limits of the HTTP entry (docs/integrations/mcp-server.md, "Rate limits of the HTTP
// entry", #844): by key first, by address second, bounded, and a clock the test moves.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import {
  DEFAULT_RATE,
  ConfigError,
  addressBucket,
  canonicalIp,
  clientAddress,
  createHttpHandler,
  createRateLimiter,
  loadRateConfig,
  type RateConfig,
} from "../src/index.js";

const KEY_A = mockKey("agent", 1);
const KEY_B = mockKey("agent", 2);
const IP = "203.0.113.7";

let mock: MockLevyrail;
let baseUrl: string;
let clock = 1_000_000;

beforeAll(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

const rate = (over: Partial<RateConfig> = {}): RateConfig => ({
  ...DEFAULT_RATE,
  perKey: 3,
  perIpAnonymous: 2,
  perIp: 6,
  maxEntries: 5,
  ...over,
});
const handler = (over: Partial<RateConfig> = {}) =>
  createHttpHandler(
    { baseUrl, allowedOrigins: [], port: 0 },
    { rate: rate(over), now: () => clock },
  );

function call(key: string | null, headers: Record<string, string> = {}): Request {
  return new Request("http://levyrail.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key === null ? {} : { authorization: `Bearer ${key}` }),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "check_budget", arguments: {} },
    }),
  });
}
async function go(
  h: ReturnType<typeof handler>,
  key: string | null,
  address: string | undefined = IP,
  headers: Record<string, string> = {},
) {
  const r = await h(call(key, headers), { remoteAddress: address });
  const body = await r.text();
  return { status: r.status, body, retryAfter: r.headers.get("retry-after") };
}

describe("a tenant at its limit does not refuse another", () => {
  it("A gets 429 with Retry-After, B on the same address is served, and the API saw nothing for A", async () => {
    const h = handler();
    for (let i = 0; i < 3; i++) expect((await go(h, KEY_A)).status).toBe(200);
    const before = mock.requests.length;
    const refused = await go(h, KEY_A);
    expect(refused.status).toBe(429);
    expect(JSON.parse(refused.body)).toEqual({ error: "rate_limited" });
    expect(Number(refused.retryAfter)).toBeGreaterThanOrEqual(1);
    expect(Number(refused.retryAfter)).toBeLessThanOrEqual(60);
    expect(mock.requests.length).toBe(before);
    expect((await go(h, KEY_B)).status).toBe(200);
  });

  it("two keys on one address each have their own count, and share only the address cap", async () => {
    const h = handler({ perKey: 2, perIp: 3 });
    expect((await go(h, KEY_A)).status).toBe(200);
    expect((await go(h, KEY_A)).status).toBe(200);
    expect((await go(h, KEY_B)).status).toBe(200); // the address cap's third
    expect((await go(h, KEY_B)).status).toBe(429); // the address cap, not B's own count
    expect((await go(h, KEY_A)).status).toBe(429); // A's own count
  });

  it("a refusal by the key does not spend the shared address cap", async () => {
    const h = handler({ perKey: 1, perIp: 2 });
    expect((await go(h, KEY_A)).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await go(h, KEY_A)).status).toBe(429);
    expect((await go(h, KEY_B)).status).toBe(200); // the address cap's second, not its seventh
  });

  it("another address has another cap", async () => {
    const h = handler({ perKey: 100, perIp: 1 });
    expect((await go(h, KEY_A, "198.51.100.1")).status).toBe(200);
    expect((await go(h, KEY_A, "198.51.100.1")).status).toBe(429);
    expect((await go(h, KEY_B, "198.51.100.2")).status).toBe(200);
  });
  it("a refusal by the address cap does not spend the tenant's own count", async () => {
    const h = handler({ perKey: 3, perIp: 3 });
    const noisy = mockKey("agent", 3);
    for (let i = 0; i < 3; i++) expect((await go(h, noisy)).status).toBe(200); // the address cap is spent
    for (let i = 0; i < 5; i++) expect((await go(h, KEY_B)).status).toBe(429); // B retries: refused
    // the same window, another address: B still has all of its own three
    for (let i = 0; i < 3; i++) expect((await go(h, KEY_B, "198.51.100.9")).status).toBe(200);
    expect((await go(h, KEY_B, "198.51.100.9")).status).toBe(429);
  });

  it("an anonymous call refused by its own bucket does not spend the address cap", async () => {
    const h = handler({ perIpAnonymous: 1, perIp: 2 });
    expect((await go(h, null)).status).toBe(401);
    for (let i = 0; i < 5; i++) expect((await go(h, null)).status).toBe(429);
    expect((await go(h, KEY_A)).status).toBe(200); // the cap's second, not its seventh
  });

  it("with no proxy (hops 0) the X-Forwarded-For header gives no bucket, through the handler", async () => {
    const h = handler({ perKey: 100, perIp: 2 }); // hops 0
    const via = (spoof: string) => go(h, KEY_A, IP, { "x-forwarded-for": spoof });
    expect((await via("1.1.1.1")).status).toBe(200);
    expect((await via("2.2.2.2")).status).toBe(200);
    expect((await via("3.3.3.3")).status).toBe(429);
  });
});

describe("garbage", () => {
  it("junk keys of one address leave a quarter of its cap to the keys the API accepted (F7-5)", async () => {
    const h = handler({
      perKey: 100,
      perIp: 20,
      maxEntries: 100,
      unproven: 100,
      unprovenPerIp: 100,
    });
    // two tenants behind one hosted client's address, both known to the API
    for (const key of [KEY_A, KEY_B]) expect((await go(h, key)).status).toBe(200);
    const junk = [];
    for (let i = 0; i < 40; i++) junk.push((await go(h, `lr_live_junk${String(i)}`)).status);
    expect(junk.filter((s) => s === 200)).toHaveLength(13); // of fifteen: each tenant's first call was one
    expect(junk.slice(13).every((s) => s === 429)).toBe(true);
    // each tenant is still served, up to the address's own cap
    for (const key of [KEY_A, KEY_B, KEY_A, KEY_B, KEY_A])
      expect((await go(h, key)).status).toBe(200);
    expect((await go(h, KEY_B)).status).toBe(429);
    // and a new window is a new count for a key not known yet
    clock += 60_000;
    expect((await go(h, "lr_live_junk-new")).status).toBe(200);
  });

  it("rotating junk keys from one address stop at the address cap, and memory stays bounded", () => {
    const limiter = createRateLimiter(rate({ perKey: 100, perIp: 4, maxEntries: 5 }), () => clock);
    const results: number[] = [];
    for (let i = 0; i < 40; i++)
      results.push(limiter.check({ key: `lr_test_junk${String(i)}`, address: IP }));
    expect(results.filter((w) => w === 0)).toHaveLength(4);
    expect(limiter.sizes().perKey).toBeLessThanOrEqual(5);
    expect(limiter.sizes().perIp).toBeLessThanOrEqual(5);
  });

  it("calls with no key or a malformed one are limited per address, and are still 401 until then", async () => {
    const h = handler({ perIpAnonymous: 2, perIp: 100 });
    expect((await go(h, null)).status).toBe(401);
    expect((await go(h, null, IP, { authorization: "Basic abc" })).status).toBe(401);
    expect((await go(h, null)).status).toBe(429);
    // a tenant on the same address is not touched by the anonymous bucket
    expect((await go(h, KEY_A)).status).toBe(200);
  });

  it("many addresses of anonymous calls cannot grow the maps past the bound", () => {
    const limiter = createRateLimiter(rate({ maxEntries: 5 }), () => clock);
    for (let i = 0; i < 50; i++) limiter.check({ key: null, address: `198.51.100.${String(i)}` });
    expect(limiter.sizes().perIpAnonymous).toBe(5);
    expect(limiter.sizes().perIp).toBe(5);
  });
});

describe("windows and the least recently used", () => {
  it("a window that ends restarts the count", async () => {
    const h = handler({ perKey: 1 });
    expect((await go(h, KEY_A)).status).toBe(200);
    expect((await go(h, KEY_A)).status).toBe(429);
    clock += 60_001;
    expect((await go(h, KEY_A)).status).toBe(200);
  });

  it("a clock that steps back does not hold a caller longer than one window", () => {
    const limiter = createRateLimiter(rate({ perKey: 1 }), () => clock);
    limiter.check({ key: "lr_test_a", address: null });
    expect(limiter.check({ key: "lr_test_a", address: null })).toBeGreaterThan(0);
    clock -= 600_000;
    expect(limiter.check({ key: "lr_test_a", address: null })).toBe(0);
    clock += 600_000;
  });

  it("Retry-After counts down to the end of the window", () => {
    const limiter = createRateLimiter(rate({ perKey: 1 }), () => clock);
    expect(limiter.check({ key: "lr_test_a", address: null })).toBe(0);
    clock += 20_000;
    expect(limiter.check({ key: "lr_test_a", address: null })).toBe(40);
  });

  it("drops the least recently used entry, not the most recent", () => {
    const limiter = createRateLimiter(rate({ perKey: 1, maxEntries: 2 }), () => clock);
    limiter.check({ key: "lr_test_a", address: null }); // a: 1
    limiter.check({ key: "lr_test_b", address: null }); // b: 1
    expect(limiter.check({ key: "lr_test_a", address: null })).toBeGreaterThan(0); // a: 2, now most recent
    limiter.check({ key: "lr_test_c", address: null }); // drops b
    expect(limiter.check({ key: "lr_test_a", address: null })).toBeGreaterThan(0); // a is remembered
    expect(limiter.check({ key: "lr_test_b", address: null })).toBe(0); // b was forgiven
  });
});

describe("the address", () => {
  it("is the element hops from the right; left entries and the header with no proxy are ignored", () => {
    expect(clientAddress("1.1.1.1, 2.2.2.2, 3.3.3.3", "9.9.9.9", 1)).toBe("3.3.3.3");
    expect(clientAddress("1.1.1.1, 2.2.2.2, 3.3.3.3", "9.9.9.9", 2)).toBe("2.2.2.2");
    expect(clientAddress("1.1.1.1", "9.9.9.9", 0)).toBe("9.9.9.9");
    expect(clientAddress("not-an-ip", "9.9.9.9", 1)).toBeNull();
    expect(clientAddress(null, "9.9.9.9", 1)).toBeNull();
    expect(clientAddress("1.1.1.1", "9.9.9.9", 2)).toBeNull();
  });

  it("buckets an IPv6 client by its /64, so rotating inside one is one bucket", () => {
    expect(addressBucket("203.0.113.7")).toBe("203.0.113.7");
    expect(addressBucket("2001:db8:1:2::1")).toBe("2001:0db8:0001:0002::/64");
    expect(addressBucket("2001:db8:1:2:ffff:ffff:ffff:ffff")).toBe("2001:0db8:0001:0002::/64");
    expect(addressBucket("2001:db8:1:3::1")).not.toBe(addressBucket("2001:db8:1:2::1"));
    expect(addressBucket("::1")).toBe("0000:0000:0000:0000::/64");
    const limiter = createRateLimiter(rate({ perKey: 100, perIp: 3 }), () => clock);
    const results = Array.from({ length: 10 }, (_, i) =>
      limiter.check({ key: `lr_test_junk${String(i)}`, address: `2001:db8:1:2::${String(i + 1)}` }),
    );
    expect(results.filter((w) => w === 0)).toHaveLength(3);
  });

  it("has one text for one client", () => {
    expect(canonicalIp("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(canonicalIp("2001:DB8::1")).toBe("2001:db8::1");
    expect(canonicalIp("fe80::1%eth0")).toBeNull();
    expect(canonicalIp("example.com")).toBeNull();
  });

  it("a spoofed left entry does not give a client another bucket", async () => {
    const h = createHttpHandler(
      { baseUrl, allowedOrigins: [], port: 0 },
      { rate: rate({ perKey: 100, perIp: 2, trustedProxyHops: 1 }), now: () => clock },
    );
    const via = (spoof: string) =>
      go(h, KEY_A, "10.0.0.1", { "x-forwarded-for": `${spoof}, ${IP}` });
    expect((await via("1.1.1.1")).status).toBe(200);
    expect((await via("2.2.2.2")).status).toBe(200);
    expect((await via("3.3.3.3")).status).toBe(429);
  });

  it("no usable address: a keyed call is limited by its key only, so no tenant shares a bucket", async () => {
    const h = createHttpHandler(
      { baseUrl, allowedOrigins: [], port: 0 },
      { rate: rate({ perKey: 100, perIp: 1, trustedProxyHops: 1 }), now: () => clock },
    );
    for (const key of [KEY_A, KEY_B, KEY_A, KEY_B])
      expect((await go(h, key, "10.0.0.1")).status).toBe(200); // no X-Forwarded-For
  });
});

describe("what a refusal shows", () => {
  it("contains no key, no hash, no address", async () => {
    const h = handler({ perKey: 1 });
    await go(h, KEY_A, "10.0.0.1");
    const r = await h(call(KEY_A), { remoteAddress: "10.0.0.1" });
    expect(r.status).toBe(429);
    const shown = (await r.text()) + JSON.stringify([...r.headers]);
    const hash = (k: string) => createHash("sha256").update(k).digest("hex");
    for (const secret of [KEY_A, KEY_B, hash(KEY_A), hash(KEY_B), IP, "10.0.0.1"])
      expect(shown).not.toContain(secret);
  });
});

describe("configuration", () => {
  it("has defaults and reads the variables", () => {
    expect(loadRateConfig({})).toEqual(DEFAULT_RATE);
    expect(
      loadRateConfig({
        LEVYRAIL_MCP_RATE_PER_KEY: "7",
        LEVYRAIL_MCP_RATE_WINDOW_SECONDS: "10",
        LEVYRAIL_MCP_TRUSTED_PROXY_HOPS: "1",
      }),
    ).toMatchObject({ perKey: 7, windowMs: 10_000, trustedProxyHops: 1 });
    expect(loadRateConfig({ LEVYRAIL_MCP_TRUSTED_PROXY_HOPS: "0" }).trustedProxyHops).toBe(0);
  });

  it.each([
    ["LEVYRAIL_MCP_RATE_PER_KEY", "0"],
    ["LEVYRAIL_MCP_RATE_PER_KEY", "-1"],
    ["LEVYRAIL_MCP_RATE_PER_KEY", "1.5"],
    ["LEVYRAIL_MCP_RATE_PER_KEY", "abc"],
    ["LEVYRAIL_MCP_RATE_PER_IP", "1000001"],
    ["LEVYRAIL_MCP_TRUSTED_PROXY_HOPS", "11"],
  ])("refuses %s=%s, naming the variable and not the value", (name, value) => {
    let error: unknown;
    try {
      loadRateConfig({ [name]: value });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(name);
    expect((error as Error).message).not.toContain(`"${value}"`);
  });
});

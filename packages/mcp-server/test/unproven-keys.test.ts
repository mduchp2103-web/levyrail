// F13-25 / R7-2 (#844): every call this entry forwards reaches the API from one egress address, and
// the API counts that address before it reads the key. A key the API has not accepted yet may spend
// only a small, fixed share of that budget, per address and in all, so junk keys cannot refuse the
// calls of tenants whose keys work. Two tenants, several addresses, a clock the test moves.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LevyrailError, createClient } from "@levyrail/sdk";
import { Problem } from "../../contracts/src/problem.js";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import {
  ACCEPTED_MS,
  DEFAULT_RATE,
  ConfigError,
  createHttpHandler,
  createKeyGate,
  loadRateConfig,
  type RateConfig,
} from "../src/index.js";

const KEY_A = mockKey("agent", 11); // tenant A
const KEY_B = mockKey("agent", 12); // tenant B
const junk = (i: number) => `lr_live_junk${String(i).padStart(6, "0")}`;

let mock: MockLevyrail;
let baseUrl: string;
let clock = 5_000_000;

beforeAll(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

const rate = (over: Partial<RateConfig> = {}): RateConfig => ({
  ...DEFAULT_RATE,
  perKey: 1000,
  perIp: 1000,
  unprovenPerIp: 3,
  unproven: 8,
  ...over,
});
const handler = (over: Partial<RateConfig> = {}) =>
  createHttpHandler(
    { baseUrl, allowedOrigins: [], port: 0 },
    { rate: rate(over), now: () => clock },
  );

function call(key: string): Request {
  return new Request("http://levyrail.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "check_budget", arguments: {} },
    }),
  });
}
const go = async (h: ReturnType<typeof handler>, key: string, address: string) => {
  const r = await h(call(key), { remoteAddress: address });
  return { status: r.status, body: await r.text() };
};
/** The API calls made with `key` since `from`. */
const seen = (key: string, from: number) =>
  mock.requests.slice(from).filter((q) => q.headers.authorization === `Bearer ${key}`).length;
const seenJunk = (from: number) =>
  mock.requests
    .slice(from)
    .filter((q) => q.headers.authorization?.startsWith("Bearer lr_live_junk")).length;

const plain = (status: number) =>
  new Response("{}", { status, headers: { "content-type": "application/json" } });

describe("junk keys cannot spend the API budget of every tenant", () => {
  it("rotating junk keys from many addresses reach the API at most three times `unproven` a window", async () => {
    const h = handler();
    const from = mock.requests.length;
    expect((await go(h, KEY_A, "198.51.100.1")).status).toBe(200); // A's key is accepted once
    for (let i = 0; i < 130; i++) await go(h, junk(i), `203.0.113.${String(i % 13)}`);
    expect(seenJunk(from)).toBeLessThanOrEqual(24); // the clean, overflow and suspect pools
    // A, already accepted, still reaches the API in the same window
    const before = seen(KEY_A, from);
    const a = await go(h, KEY_A, "198.51.100.1");
    expect(a.status).toBe(200);
    expect(a.body).not.toContain("rate_limited");
    expect(seen(KEY_A, from)).toBe(before + 1);
  });

  it("one address spends at most `unprovenPerIp`, so a new tenant elsewhere is still served", async () => {
    clock += 60_001;
    const h = handler();
    const from = mock.requests.length;
    for (let i = 0; i < 50; i++) await go(h, junk(1000 + i), "203.0.113.200");
    expect(seenJunk(from)).toBe(3);
    // B has never been seen: its first call still reaches the API, and its key is accepted
    const b = await go(h, KEY_B, "198.51.100.2");
    expect(b.status).toBe(200);
    expect(seen(KEY_B, from)).toBe(1);
    expect(b.body).not.toContain("rate_limited");
  });

  it("a key the API refused is answered here for the rest of the window, not sent again", async () => {
    clock += 60_001;
    const h = handler({ unprovenPerIp: 100, unproven: 100 });
    const from = mock.requests.length;
    for (let i = 0; i < 5; i++) await go(h, junk(5000), "203.0.113.201");
    expect(seenJunk(from)).toBe(1);
    clock += 60_001;
    await go(h, junk(5000), "203.0.113.201");
    expect(seenJunk(from)).toBe(2); // a new window asks the API again
  });

  it("an accepted key does not spend the unproven share", async () => {
    clock += 60_001;
    const h = handler({ unprovenPerIp: 1, unproven: 1 });
    const from = mock.requests.length;
    for (let i = 0; i < 6; i++) expect((await go(h, KEY_A, "198.51.100.3")).status).toBe(200);
    expect(seen(KEY_A, from)).toBe(6);
  });
});

describe("the gate, with an API the test answers", () => {
  const problemOf = (status: number, code: string) =>
    new Response(
      JSON.stringify({
        type: `https://levyrail.com/problems/${code}`,
        title: "t",
        status,
        code,
        retryable: false,
      }),
      { status, headers: { "content-type": "application/problem+json" } },
    );
  const url = "https://api.levyrail.test/v1/budget";
  const open = (over: Partial<RateConfig> = {}) =>
    rate({ unprovenPerIp: 100, unproven: 100, ...over });

  it("only a 2xx or a live-key problem of the API accepts a key; a 401 takes the acceptance away", async () => {
    const sent: Response[] = [];
    let next: () => Response = () => plain(500);
    const gate = createKeyGate(
      open(),
      () => clock,
      () => {
        const r = next();
        sent.push(r);
        return Promise.resolve(r);
      },
    );
    const f = gate.fetchFor("lr_live_k1", "203.0.113.9");
    const neutral: (() => Response)[] = [
      () => plain(500),
      () => problemOf(429, "rate_limited"),
      () => problemOf(404, "not_found"), // the API's own answer before any key is read
      () => plain(403), // a proxy or firewall in front of the API, not the API
      () => new Response("<html>", { status: 400, headers: { "content-type": "text/html" } }),
    ];
    neutral.push(
      () =>
        new Response(
          JSON.stringify({ type: "https://example.com/x", status: 403, code: "forbidden_scope" }),
          { status: 403, headers: { "content-type": "application/problem+json" } },
        ),
    ); // the type and the code disagree: not the API's catalogue
    for (const n of neutral) {
      next = n;
      await f(url);
      expect(gate.proven("lr_live_k1")).toBe(false);
    }
    next = () => problemOf(403, "forbidden_scope"); // a live key without the scope
    await f(url);
    expect(gate.proven("lr_live_k1")).toBe(true);
    next = () => problemOf(401, "unauthorized"); // revoked since
    await f(url);
    expect(gate.proven("lr_live_k1")).toBe(false);
    const before = sent.length;
    const local = await f(url);
    expect(local.status).toBe(401);
    expect(Problem.safeParse(await local.json()).success).toBe(true);
    expect(sent.length).toBe(before);
    next = () => plain(200);
    const g2 = gate.fetchFor("lr_live_k9", null);
    await g2(url);
    expect(gate.proven("lr_live_k9")).toBe(true);
  });

  it("a refusal for the share is a 429 problem of the API's schema with Retry-After, naming nothing", async () => {
    let calls = 0;
    const gate = createKeyGate(
      rate({ unprovenPerIp: 1, unproven: 1 }),
      () => clock,
      () => {
        calls += 1;
        return Promise.resolve(plain(500));
      },
    );
    await gate.fetchFor("lr_live_k2", "203.0.113.10")(url);
    const r = await gate.fetchFor("lr_live_k3", "203.0.113.11")(url);
    expect(calls).toBe(1);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    const body: unknown = await r.json();
    expect(Problem.safeParse(body).success).toBe(true);
    expect(body).toMatchObject({ status: 429, code: "rate_limited" });
    const shown = JSON.stringify(body) + JSON.stringify([...r.headers]);
    for (const secret of ["lr_live_k2", "lr_live_k3", "203.0.113.10", "203.0.113.11"])
      expect(shown).not.toContain(secret);
  });

  it("addresses that sent a refused key spend their own pool: a new tenant on a clean address is served", async () => {
    clock += 60_001;
    let calls = 0;
    const gate = createKeyGate(
      rate({ unprovenPerIp: 100, unproven: 6 }),
      () => clock,
      (input, init) => {
        calls += 1;
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        return Promise.resolve(auth.includes("junk") ? problemOf(401, "unauthorized") : plain(200));
      },
    );
    const call = (key: string, address: string) =>
      gate.fetchFor(key, address)(url, { headers: { authorization: `Bearer ${key}` } });
    // four attacker addresses: one junk call each from the clean pool, then the suspect pool
    for (let i = 0; i < 40; i++) await call(junk(20_000 + i), `192.0.2.${String(i % 4)}`);
    expect(calls).toBe(10); // the first call of each address from the clean pool, then 6 suspect
    const r = await call(KEY_B, "198.51.100.77");
    expect(r.status).toBe(200);
    expect(calls).toBe(11);
  });

  it("two fixed addresses with parallel junk at each window start do not hold new tenants out", async () => {
    let t = 7_000_000;
    let sent = 0;
    const gate = createKeyGate(
      DEFAULT_RATE,
      () => t,
      async (_i, init) => {
        sent += 1;
        await new Promise((r) => setTimeout(r, 2));
        t += 20; // the answer takes 20 ms
        const live = !(new Headers(init?.headers).get("authorization") ?? "").includes("junk");
        return live ? plain(200) : problemOf(401, "unauthorized");
      },
    );
    let n = 0;
    const served: number[] = [];
    for (let w = 0; w < 5; w++) {
      // 5 parallel junk calls from each of the same two addresses, at the start of each window
      await Promise.all(
        ["192.0.2.201", "192.0.2.202"].flatMap((a) =>
          Array.from({ length: 5 }, () => gate.fetchFor(junk(50_000 + n++), a)(url)),
        ),
      );
      t += 30_000;
      // each window a tenant whose key is not accepted yet, on a clean address
      const tenant = mockKey("agent", 20 + w);
      const r = await gate.fetchFor(tenant, `198.51.100.${String(150 + w)}`)(url, {
        headers: { authorization: `Bearer ${tenant}` },
      });
      served.push(r.status);
      t += 30_000 + 500;
    }
    expect(served).toEqual([200, 200, 200, 200, 200]);
    expect(sent).toBeLessThanOrEqual(5 * (2 + 1) + 5 * 10); // per window: one clean call per address, the tenant, the suspect pool
  });

  it("junk from fixed addresses does not spend the pool of a shared address's second new key", async () => {
    let t = 9_000_000;
    const gate = createKeyGate(
      DEFAULT_RATE,
      () => t,
      async (_i, init) => {
        await new Promise((r) => setTimeout(r, 1));
        const live = !(new Headers(init?.headers).get("authorization") ?? "").includes("junk");
        return live ? plain(200) : problemOf(401, "unauthorized");
      },
    );
    const send = (key: string, address: string) =>
      gate.fetchFor(key, address)(url, { headers: { authorization: `Bearer ${key}` } });
    let n = 0;
    const served: number[] = [];
    for (let w = 0; w < 4; w++) {
      // three fixed attacker addresses, 5 junk calls each, every window
      for (const a of ["192.0.2.211", "192.0.2.212", "192.0.2.213"])
        for (let i = 0; i < 5; i++) await send(junk(60_000 + n++), a);
      // a shared egress (a hosted MCP client): two tenants with new keys this window
      const shared = "198.51.100.250";
      expect((await send(mockKey("agent", 40 + 2 * w), shared)).status).toBe(200); // its one clean call
      served.push((await send(mockKey("agent", 41 + 2 * w), shared)).status);
      t += 60_001;
    }
    expect(served).toEqual([200, 200, 200, 200]);
  });

  it("two IPv6 addresses in one /64 share one address count", async () => {
    clock += 60_001;
    let calls = 0;
    const gate = createKeyGate(
      rate({ unprovenPerIp: 2, unproven: 100 }),
      () => clock,
      () => {
        calls += 1;
        return Promise.resolve(plain(500));
      },
    );
    for (let i = 0; i < 6; i++)
      await gate.fetchFor(junk(30_000 + i), `2001:db8:5:6::${String(i + 1)}`)(url);
    expect(calls).toBe(2);
    await gate.fetchFor(junk(30_100), "2001:db8:5:7::1")(url);
    expect(calls).toBe(3);
  });

  it("with no address only the global pool applies", async () => {
    clock += 60_001;
    let calls = 0;
    const gate = createKeyGate(
      rate({ unprovenPerIp: 1, unproven: 3 }),
      () => clock,
      () => {
        calls += 1;
        return Promise.resolve(plain(500));
      },
    );
    for (let i = 0; i < 6; i++) await gate.fetchFor(junk(31_000 + i), null)(url);
    expect(calls).toBe(3);
  });

  it("a new key's parallel first calls beyond the address count are refused here, not sent", async () => {
    clock += 60_001;
    let calls = 0;
    const gate = createKeyGate(
      rate({ unprovenPerIp: 2, unproven: 100 }),
      () => clock,
      async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 5));
        return plain(200);
      },
    );
    const f = gate.fetchFor("lr_live_new", "198.51.100.88");
    const statuses = (await Promise.all(Array.from({ length: 5 }, () => f(url)))).map(
      (r) => r.status,
    );
    expect(calls).toBe(2);
    expect(statuses.filter((s) => s === 429)).toHaveLength(3);
    expect(gate.proven("lr_live_new")).toBe(true);
    expect((await f(url)).status).toBe(200); // accepted now: the count no longer applies
  });

  it("memory stays bounded under rotating keys and addresses", async () => {
    const gate = createKeyGate(
      rate({ maxEntries: 5, unprovenPerIp: 1000, unproven: 1000 }),
      () => clock,
      () => Promise.resolve(problemOf(401, "unauthorized")),
    );
    for (let i = 0; i < 50; i++) await gate.fetchFor(junk(9000 + i), `203.0.113.${String(i)}`)(url);
    const s = gate.sizes();
    expect(s.refused).toBeLessThanOrEqual(5);
    expect(s.proven).toBeLessThanOrEqual(5);
    expect(s.unprovenPerIp).toBeLessThanOrEqual(5);
    expect(s.suspect).toBeLessThanOrEqual(5);
    expect(s.cleanTaken).toBeLessThanOrEqual(5);
  });
});

describe("how long an acceptance lasts (C14 nit on #2582)", () => {
  it("holds after some hours, and ends 24 hours after the key's last accepted call", async () => {
    let t = 20_000_000;
    const gate = createKeyGate(
      rate({ unprovenPerIp: 100, unproven: 100 }),
      () => t,
      () => Promise.resolve(plain(200)),
    );
    await gate.fetchFor("lr_live_long", "203.0.113.70")("https://api.levyrail.test/v1/budget");
    expect(gate.proven("lr_live_long")).toBe(true);
    t += 5 * 3_600_000;
    expect(gate.proven("lr_live_long")).toBe(true);
    t += ACCEPTED_MS - 5 * 3_600_000 - 1;
    expect(gate.proven("lr_live_long")).toBe(true);
    t += 2;
    expect(gate.proven("lr_live_long")).toBe(false);
  });
});

describe("hard rule 5: a call refused here was never sent", () => {
  it("a proposal refused by the share fails at once as a refusal, outcome known, one attempt, nothing sent", async () => {
    clock += 60_001;
    let calls = 0;
    const gate = createKeyGate(
      rate({ unprovenPerIp: 1, unproven: 1 }),
      () => clock,
      () => {
        calls += 1;
        return Promise.resolve(plain(500));
      },
    );
    await gate.fetchFor(junk(40_000), "203.0.113.60")(baseUrl);
    const client = createClient({
      apiKey: KEY_A,
      baseUrl,
      timeoutMs: 15_000,
      maxRetries: 1,
      maxWaitMs: 5_000,
      fetch: gate.fetchFor(KEY_A, "203.0.113.61"),
    });
    const fromMock = mock.requests.length;
    const error: unknown = await client.actions
      .propose({
        type: "http.request",
        payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "x" },
        estimate: { amount_micros: "1", currency: "USD" },
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LevyrailError);
    expect((error as LevyrailError).code).toBe("rate_limited");
    expect((error as LevyrailError).outcomeUnknown).toBe(false);
    expect(calls).toBe(1); // only the first key's call
    expect(mock.requests.length).toBe(fromMock);
  });
});

describe("configuration of the share", () => {
  it("has defaults below the API's 120 a minute, and reads the variables", () => {
    expect(3 * DEFAULT_RATE.unproven).toBeLessThan(120); // the three pools together
    expect(DEFAULT_RATE.unprovenPerIp).toBeLessThanOrEqual(DEFAULT_RATE.unproven);
    expect(
      loadRateConfig({
        LEVYRAIL_MCP_RATE_UNPROVEN_PER_IP: "4",
        LEVYRAIL_MCP_RATE_UNPROVEN: "9",
      }),
    ).toMatchObject({ unprovenPerIp: 4, unproven: 9 });
  });

  it("refuses to start in production without the measured hop count (C14 point 3)", () => {
    for (const hops of [undefined, ""]) {
      const env = { NODE_ENV: "production", LEVYRAIL_MCP_TRUSTED_PROXY_HOPS: hops };
      expect(() => loadRateConfig(env)).toThrow(ConfigError);
      expect(() => loadRateConfig(env)).toThrow("LEVYRAIL_MCP_TRUSTED_PROXY_HOPS");
    }
    const set = { NODE_ENV: "production", LEVYRAIL_MCP_TRUSTED_PROXY_HOPS: "2" };
    expect(loadRateConfig(set).trustedProxyHops).toBe(2);
    expect(loadRateConfig({ NODE_ENV: "development" }).trustedProxyHops).toBe(0);
  });

  it.each([
    ["LEVYRAIL_MCP_RATE_UNPROVEN", "0"],
    ["LEVYRAIL_MCP_RATE_UNPROVEN_PER_IP", "x"],
  ])("refuses %s=%s, naming the variable", (name, value) => {
    expect(() => loadRateConfig({ [name]: value })).toThrow(ConfigError);
    expect(() => loadRateConfig({ [name]: value })).toThrow(name);
  });
});

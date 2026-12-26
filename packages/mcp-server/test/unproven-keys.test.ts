// F13-25 / R7-2 (#844): every call this entry forwards reaches the API from one egress address, and
// the API counts that address before it reads the key. A key the API has not accepted yet may spend
// only a small, fixed share of that budget, per address and in all, so junk keys cannot refuse the
// calls of tenants whose keys work. Two tenants, several addresses, a clock the test moves.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import {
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

describe("junk keys cannot spend the API budget of every tenant", () => {
  it("rotating junk keys from many addresses reach the API at most `unproven` times a window", async () => {
    const h = handler();
    const from = mock.requests.length;
    expect((await go(h, KEY_A, "198.51.100.1")).status).toBe(200); // A's key is accepted once
    for (let i = 0; i < 130; i++) await go(h, junk(i), `203.0.113.${String(i % 13)}`);
    expect(seenJunk(from)).toBeLessThanOrEqual(8);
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
  const answer = (status: number) => () =>
    Promise.resolve(
      new Response("{}", { status, headers: { "content-type": "application/json" } }),
    );
  const url = "https://api.levyrail.test/v1/budget";

  it("only an answer that is not 401, 429 or 5xx proves a key; a 401 takes a proof away", async () => {
    const statuses: number[] = [];
    let next = 500;
    const gate = createKeyGate(
      rate({ unprovenPerIp: 100, unproven: 100 }),
      () => clock,
      () => {
        statuses.push(next);
        return answer(next)();
      },
    );
    const f = gate.fetchFor("lr_live_k1", "203.0.113.9");
    for (const s of [500, 429]) {
      next = s;
      await f(url);
      expect(gate.proven("lr_live_k1")).toBe(false);
    }
    next = 403; // a live key without the scope is a live key
    await f(url);
    expect(gate.proven("lr_live_k1")).toBe(true);
    next = 401; // revoked since
    await f(url);
    expect(gate.proven("lr_live_k1")).toBe(false);
    const before = statuses.length;
    const local = await f(url);
    expect(local.status).toBe(401);
    expect(local.headers.get("content-type")).toContain("application/problem+json");
    expect(statuses.length).toBe(before);
  });

  it("a refusal for the share is a 429 problem with Retry-After, made here and naming nothing", async () => {
    let calls = 0;
    const gate = createKeyGate(
      rate({ unprovenPerIp: 1, unproven: 1 }),
      () => clock,
      () => {
        calls += 1;
        return answer(500)();
      },
    );
    await gate.fetchFor("lr_live_k2", "203.0.113.10")(url);
    const r = await gate.fetchFor("lr_live_k3", "203.0.113.11")(url);
    expect(calls).toBe(1);
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    const body = (await r.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: 429, code: "rate_limited" });
    const shown = JSON.stringify(body) + JSON.stringify([...r.headers]);
    for (const secret of ["lr_live_k2", "lr_live_k3", "203.0.113.10", "203.0.113.11"])
      expect(shown).not.toContain(secret);
  });

  it("memory stays bounded under rotating keys", async () => {
    const gate = createKeyGate(
      rate({ maxEntries: 5, unprovenPerIp: 1000, unproven: 1000 }),
      () => clock,
      answer(401),
    );
    for (let i = 0; i < 50; i++) await gate.fetchFor(junk(9000 + i), `203.0.113.${String(i)}`)(url);
    const s = gate.sizes();
    expect(s.refused).toBeLessThanOrEqual(5);
    expect(s.proven).toBeLessThanOrEqual(5);
    expect(s.unprovenPerIp).toBeLessThanOrEqual(5);
  });
});

describe("configuration of the share", () => {
  it("has defaults below the API's 120 a minute, and reads the variables", () => {
    expect(DEFAULT_RATE.unproven).toBeLessThan(120);
    expect(DEFAULT_RATE.unprovenPerIp).toBeLessThanOrEqual(DEFAULT_RATE.unproven);
    expect(
      loadRateConfig({
        LEVYRAIL_MCP_RATE_UNPROVEN_PER_IP: "4",
        LEVYRAIL_MCP_RATE_UNPROVEN: "9",
      }),
    ).toMatchObject({ unprovenPerIp: 4, unproven: 9 });
  });

  it.each([
    ["LEVYRAIL_MCP_RATE_UNPROVEN", "0"],
    ["LEVYRAIL_MCP_RATE_UNPROVEN_PER_IP", "x"],
  ])("refuses %s=%s, naming the variable", (name, value) => {
    expect(() => loadRateConfig({ [name]: value })).toThrow(ConfigError);
    expect(() => loadRateConfig({ [name]: value })).toThrow(name);
  });
});

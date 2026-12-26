// F13-25 / R7-2 (#844), the MCP half of ADR-005 §13 item 6: every call the MCP makes for a user
// reaches the API from the MCP's own egress, so the MCP names the address it counted, under a secret
// only the API and the MCP hold. Two tenants on two addresses, through the real handler.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import {
  ConfigError,
  DEFAULT_RATE,
  createHttpHandler,
  loadHttpConfig,
  type HttpConfig,
  type RateConfig,
} from "../src/index.js";

const KEY_A = mockKey("agent", 61);
const KEY_B = mockKey("agent", 62);
const SECRET = "fwd-secret-for-tests-only-0123456789abcdef";

let mock: MockLevyrail;
let baseUrl: string;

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
  ...over,
});
const handler = (config: Partial<HttpConfig> = {}, over: Partial<RateConfig> = {}) =>
  createHttpHandler({ baseUrl, allowedOrigins: [], port: 0, ...config }, { rate: rate(over) });

function call(key: string, headers: Record<string, string> = {}): Request {
  return new Request("http://levyrail.test/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...headers },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "check_budget", arguments: {} },
    }),
  });
}
/** The headers of the API calls made with `key` since `from`. */
const sentWith = (key: string, from: number) =>
  mock.requests.slice(from).filter((q) => q.headers.authorization === `Bearer ${key}`);

describe("the MCP names the address it counted, under the secret", () => {
  it("two tenants on two addresses: each API call carries its own address and the secret", async () => {
    const h = handler({ forwardSecret: SECRET });
    const from = mock.requests.length;
    expect((await h(call(KEY_A), { remoteAddress: "203.0.113.21" })).status).toBe(200);
    expect((await h(call(KEY_B), { remoteAddress: "2001:db8:7:8::42" })).status).toBe(200);
    const a = sentWith(KEY_A, from);
    const b = sentWith(KEY_B, from);
    expect(a.length).toBeGreaterThan(0);
    expect(b.length).toBeGreaterThan(0);
    for (const q of a) {
      expect(q.headers["x-levyrail-mcp-secret"]).toBe(SECRET);
      expect(q.headers["x-levyrail-client-address"]).toBe("203.0.113.21");
    }
    // the raw address, not the /64 bucket the MCP counts it in
    for (const q of b) expect(q.headers["x-levyrail-client-address"]).toBe("2001:db8:7:8::42");
  });

  it("reads the address by the hops rule, never from a left entry the caller wrote", async () => {
    const h = handler({ forwardSecret: SECRET }, { trustedProxyHops: 1 });
    const from = mock.requests.length;
    const r = await h(call(KEY_A, { "x-forwarded-for": "6.6.6.6, 198.51.100.31" }), {
      remoteAddress: "10.0.0.1",
    });
    expect(r.status).toBe(200);
    expect(sentWith(KEY_A, from).length).toBeGreaterThan(0);
    for (const q of sentWith(KEY_A, from))
      expect(q.headers["x-levyrail-client-address"]).toBe("198.51.100.31");
  });

  it("with no usable address, sends neither header", async () => {
    const h = handler({ forwardSecret: SECRET }, { trustedProxyHops: 1 });
    const from = mock.requests.length;
    expect((await h(call(KEY_A), { remoteAddress: "10.0.0.1" })).status).toBe(200); // no chain
    const sent = sentWith(KEY_A, from);
    expect(sent.length).toBeGreaterThan(0);
    for (const q of sent) {
      expect(q.headers["x-levyrail-mcp-secret"]).toBeUndefined();
      expect(q.headers["x-levyrail-client-address"]).toBeUndefined();
    }
  });

  it("with no secret configured, sends neither header, and never passes on the caller's own", async () => {
    const h = handler();
    const from = mock.requests.length;
    await h(
      call(KEY_A, {
        "x-levyrail-mcp-secret": "a-caller-guess-of-the-secret-0123456789",
        "x-levyrail-client-address": "1.2.3.4",
      }),
      { remoteAddress: "203.0.113.22" },
    );
    const sent = sentWith(KEY_A, from);
    expect(sent.length).toBeGreaterThan(0);
    for (const q of sent) {
      expect(q.headers["x-levyrail-mcp-secret"]).toBeUndefined();
      expect(q.headers["x-levyrail-client-address"]).toBeUndefined();
    }
  });

  it("a caller's own headers never replace the counted address or the secret", async () => {
    const h = handler({ forwardSecret: SECRET });
    const from = mock.requests.length;
    await h(
      call(KEY_A, { "x-levyrail-mcp-secret": "guess", "x-levyrail-client-address": "1.2.3.4" }),
      { remoteAddress: "203.0.113.23" },
    );
    expect(sentWith(KEY_A, from).length).toBeGreaterThan(0);
    for (const q of sentWith(KEY_A, from)) {
      expect(q.headers["x-levyrail-mcp-secret"]).toBe(SECRET);
      expect(q.headers["x-levyrail-client-address"]).toBe("203.0.113.23");
    }
  });

  it("a call not made for one user (the shared openapi.json probe) carries neither header", async () => {
    const h = handler({ forwardSecret: SECRET });
    const from = mock.requests.length;
    const list = new Request("http://levyrail.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${KEY_B}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect((await h(list, { remoteAddress: "203.0.113.25" })).status).toBe(200);
    const keyless = mock.requests.slice(from).filter((q) => q.headers.authorization === undefined);
    expect(keyless.length).toBeGreaterThan(0); // the probe was made
    for (const q of keyless) {
      expect(q.headers["x-levyrail-mcp-secret"]).toBeUndefined();
      expect(q.headers["x-levyrail-client-address"]).toBeUndefined();
    }
    // the user's own calls (the verifications probe goes through that user's client) carry both
    for (const q of sentWith(KEY_B, from))
      expect(q.headers["x-levyrail-client-address"]).toBe("203.0.113.25");
  });

  it("the secret is never in an answer to the caller", async () => {
    const h = handler({ forwardSecret: SECRET });
    const r = await h(call(KEY_A), { remoteAddress: "203.0.113.24" });
    const shown = (await r.text()) + JSON.stringify([...r.headers]);
    expect(shown).not.toContain(SECRET);
  });
});

describe("LEVYRAIL_MCP_FORWARD_SECRET", () => {
  const env = { LEVYRAIL_API_URL: "https://api.levyrail.test" };

  it("is optional: unset or empty, nothing is sent", () => {
    expect(loadHttpConfig(env).forwardSecret).toBeUndefined();
    expect(
      loadHttpConfig({ ...env, LEVYRAIL_MCP_FORWARD_SECRET: "" }).forwardSecret,
    ).toBeUndefined();
    expect(loadHttpConfig({ ...env, LEVYRAIL_MCP_FORWARD_SECRET: SECRET }).forwardSecret).toBe(
      SECRET,
    );
  });

  it.each([
    ["short", "only-31-characters-long-0123456"],
    ["a control character", "tab\there-0123456789abcdef0123456789abcdef"],
    ["a space", "has a space in it 0123456789abcdefghij"],
    ["not ASCII", "café-0123456789abcdef0123456789abcdef"],
  ])("refuses a value with %s, naming the variable and never the value", (_why, value) => {
    let error: unknown;
    try {
      loadHttpConfig({ ...env, LEVYRAIL_MCP_FORWARD_SECRET: value });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("LEVYRAIL_MCP_FORWARD_SECRET");
    expect((error as Error).message).not.toContain(value);
  });
});

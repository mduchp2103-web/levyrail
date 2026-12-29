// Attack file for the MCP HTTP entry's body handling (#2234 / C14-F2): whatever the body is, the
// answer is one JSON-RPC error and nothing reaches the API: never an exception out of the handler,
// never a forward. Deep nesting, bodies at the limit, odd encodings, duplicate and prototype keys,
// a batch hidden behind an object. Two tenants, one address.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { DEFAULT_RATE, MAX_BODY_BYTES, createHttpHandler } from "../src/index.js";
import { asksAboutVerify } from "../src/http.js";

const KEY_A = mockKey("agent", 1);
const KEY_B = mockKey("agent", 2);
let mock: MockLevyrail;
let handle: ReturnType<typeof createHttpHandler>;
beforeEach(async () => {
  mock = new MockLevyrail();
  const config = { baseUrl: await mock.start(), allowedOrigins: [], port: 0 };
  handle = createHttpHandler(config, { rate: { ...DEFAULT_RATE, perKey: 1000, perIp: 1000 } });
});
afterEach(async () => {
  await mock.stop();
});

const send = (key: string, body: string | Uint8Array, headers: Record<string, string> = {}) =>
  handle(
    new Request("http://levyrail.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...headers },
      body: body as BodyInit,
    }),
    { remoteAddress: "203.0.113.9" },
  );

const BAD: [string, () => string | Uint8Array][] = [
  ["500,000 open brackets", () => "[".repeat(500_000)],
  ["200,000 nested arrays, closed", () => "[".repeat(200_000) + "]".repeat(200_000)],
  ["100,000 nested objects, closed", () => '{"a":'.repeat(100_000) + "1" + "}".repeat(100_000)],
  ["a body of exactly the limit, not JSON", () => "x".repeat(MAX_BODY_BYTES)],
  ["a body one byte over the limit", () => "x".repeat(MAX_BODY_BYTES + 1)],
  ["an empty body", () => ""],
  ["only whitespace", () => " \n\t "],
  [
    "a byte order mark then a message",
    () => "\uFEFF" + JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  ],
  ["not UTF-8", () => Uint8Array.from([0xff, 0xfe, 0x7b, 0x7d])],
  ["a lone surrogate", () => '{"jsonrpc":"2.0","id":1,"method":"\\ud800"}'],
  ["NaN", () => '{"jsonrpc":"2.0","id":NaN,"method":"ping"}'],
  ["a batch behind whitespace", () => '  \n [{"jsonrpc":"2.0","id":1,"method":"ping"}]'],
  ["a batch with a byte order mark", () => '\uFEFF[{"jsonrpc":"2.0","id":1,"method":"ping"}]'],
  ["a string", () => '"[]"'],
  ["a number", () => "7"],
  ["null", () => "null"],
  ["true", () => "true"],
];

describe.each([
  ["tenant A", KEY_A],
  ["tenant B", KEY_B],
])("%s", (_name, key) => {
  it.each(BAD)("%s: a JSON-RPC or HTTP error, never a throw, never a forward", async (_n, make) => {
    let res: Response | undefined;
    try {
      res = await send(key, make());
    } catch (e) {
      throw new Error(`the handler threw: ${(e as Error).message}`, { cause: e });
    }
    expect(res.status).toBeLessThan(500);
    expect(mock.requests).toHaveLength(0);
    const text = await res.text();
    if (text !== "") {
      const j = JSON.parse(text) as { jsonrpc?: string; error?: { code?: number } };
      // a 2xx answer to these bodies can only be a JSON-RPC error: nothing was done
      if (res.status < 300) expect(typeof j.error?.code).toBe("number");
      if (j.jsonrpc !== undefined) expect(typeof j.error?.code).toBe("number");
    } else expect(res.status).toBeGreaterThanOrEqual(400);
  });

  // The exact answers at the edges, so a limit that moves by one byte, a changed error code or a
  // declared length that stops counting is caught (the loop above only says "not a 5xx").
  it("the limit is exact: at it the body is read and fails as JSON, one byte over it is 413", async () => {
    const at = await send(key, "x".repeat(MAX_BODY_BYTES));
    expect(at.status).toBe(400);
    expect(((await at.json()) as { error: { code: number } }).error.code).toBe(-32700);
    const over = await send(key, "x".repeat(MAX_BODY_BYTES + 1));
    expect(over.status).toBe(413);
    expect(await over.json()).toEqual({ error: "body_too_large" });
    expect(mock.requests).toHaveLength(0);
  });

  it("a declared length over the limit is refused before the body is read, whatever the body says", async () => {
    const res = await send(key, "{}", { "content-length": String(MAX_BODY_BYTES + 1) });
    expect(res.status).toBe(413);
    // a declared length that is no number does not count: the body itself is judged
    for (const h of ["abc", "", "-5", "NaN", "1e400"]) {
      const r = await send(key, "x", { "content-length": h });
      expect([400, 413]).toContain(r.status);
      if (h !== "1e400") expect(r.status).toBe(400);
    }
    expect(mock.requests).toHaveLength(0);
  });

  it("a batch is refused whole with the invalid-request code, a batch of one included", async () => {
    for (const b of ['[{"jsonrpc":"2.0","id":1,"method":"ping"}]', "[]", "[[]]", "[1,2,3]"]) {
      const res = await send(key, b);
      expect(res.status, b).toBe(400);
      expect(((await res.json()) as { error: { code: number } }).error.code, b).toBe(-32600);
    }
    expect(mock.requests).toHaveLength(0);
  });

  it("a prototype key or a duplicate key in one message does not smuggle a second call", async () => {
    const msg =
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"check_budget","arguments":{}},' +
      '"__proto__":{"method":"tools/call"},"id":2}';
    const res = await send(key, msg);
    expect(res.status).toBeLessThan(500);
    // at most one API call for one message, with this tenant's key only
    expect(mock.requests.length).toBeLessThanOrEqual(1);
    for (const r of mock.requests) expect(r.headers["authorization"]).toBe(`Bearer ${key}`);
  });

  it("an object that carries a batch inside its params is still one message: at most one API call", async () => {
    const msg = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "check_budget",
        arguments: {},
        batch: Array.from({ length: 50 }, (_, i) => ({
          jsonrpc: "2.0",
          id: i,
          method: "tools/call",
        })),
      },
    });
    await send(key, msg);
    expect(mock.requests.length).toBeLessThanOrEqual(1);
  });
});

describe("asksAboutVerify (which bodies cost the extra usage request)", () => {
  const call = (name: unknown) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name },
  });
  it.each([
    [{ jsonrpc: "2.0", id: 1, method: "initialize" }, true],
    [{ jsonrpc: "2.0", id: 1, method: "tools/list" }, true],
    [call("verify"), true],
    [call("get_verification"), true],
    [call("check_budget"), false],
    [call(["verify"]), false],
    [call({ toString: "verify" }), false],
    [call(undefined), false],
    [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: "verify" }, false],
    [{ jsonrpc: "2.0", id: 1, method: "tools/call", params: null }, false],
    [{ jsonrpc: "2.0", id: 1, method: "tools/call" }, false],
    [{ jsonrpc: "2.0", id: 1, method: "ping" }, false],
    [{ jsonrpc: "2.0", id: 1, method: ["initialize"] }, false],
    [[call("check_budget"), call("verify")], true],
    [[call("check_budget"), call("budget")], false],
    // a batch is one level deep: an array inside a batch is no request
    [[[call("verify")]], false],
    [[[{ jsonrpc: "2.0", id: 1, method: "initialize" }], call("check_budget")], false],
    ["verify", false],
    [7, false],
    [null, false],
    [undefined, false],
  ])("%j -> %s", (body, want) => {
    expect(asksAboutVerify(body)).toBe(want);
  });
});

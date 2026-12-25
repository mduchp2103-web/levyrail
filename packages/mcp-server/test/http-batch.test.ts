// One request is one JSON-RPC message (docs/integrations/mcp-server.md, "The HTTP entry"): an array
// body is refused whole, so the rate limits count what reaches the API. Two tenants, one address.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { DEFAULT_RATE, createHttpHandler } from "../src/index.js";

const KEY_A = mockKey("agent", 1);
const KEY_B = mockKey("agent", 2);

let mock: MockLevyrail;
let handle: ReturnType<typeof createHttpHandler>;
beforeEach(async () => {
  mock = new MockLevyrail();
  const config = { baseUrl: await mock.start(), allowedOrigins: [], port: 0 };
  handle = createHttpHandler(config, { rate: { ...DEFAULT_RATE, perKey: 3, perIp: 5 } });
});
afterEach(async () => {
  await mock.stop();
});

const call = (id: number) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "check_budget", arguments: {} },
});
const send = (key: string, body: unknown): Promise<Response> =>
  handle(
    new Request("http://levyrail.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    }),
    { remoteAddress: "203.0.113.9" },
  );

describe("an array body", () => {
  it.each([
    ["of several calls", Array.from({ length: 10 }, (_, i) => call(i))],
    ["of one call", [call(1)]],
    ["that is empty", []],
    ["inside an array", [[call(1)]]],
    ["of notifications", [{ jsonrpc: "2.0", method: "notifications/initialized" }]],
  ])("%s is refused whole: 400, -32600, and nothing reaches the API", async (_name, body) => {
    const res = await send(KEY_A, body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      jsonrpc: "2.0",
      error: { code: -32600, message: "send one JSON-RPC message per request, not a batch" },
      id: null,
    });
    expect(mock.requests).toHaveLength(0);
  });

  it("from a key-shaped value counts as a request, and the other tenant is still served", async () => {
    const batch = Array.from({ length: 10 }, (_, i) => call(i));
    for (const status of [400, 400, 400, 429])
      expect((await send("lr_junk", batch)).status).toBe(status);
    expect(mock.requests).toHaveLength(0);
    expect((await send(KEY_B, call(1))).status).toBe(200);
    expect(mock.requests.map((r) => r.headers["authorization"])).toEqual([`Bearer ${KEY_B}`]);
  });

  it("a single message is served as before", async () => {
    const res = await send(KEY_A, call(7));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: 7, result: {} });
  });
});

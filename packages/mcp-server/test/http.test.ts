// The HTTP entry (docs/integrations/mcp-server.md, "The HTTP entry"; docs/debut/install-spec.md
// §5.5) against the strict mock of the public API, calling the handler with web Requests.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import {
  MAX_BODY_BYTES,
  createHttpHandler,
  loadHttpConfig,
  type HttpConfig,
} from "../src/index.js";

const KEY_A = mockKey("agent", 1);
const KEY_B = mockKey("agent", 2);
const ORIGIN = "https://app.example.com";

let mock: MockLevyrail;
let config: HttpConfig;
let handle: (r: Request) => Promise<Response>;
/** Everything the entry answered, for the key scan. */
const seen: string[] = [];

beforeAll(async () => {
  mock = new MockLevyrail();
  config = { baseUrl: await mock.start(), allowedOrigins: [ORIGIN], port: 0 };
  handle = createHttpHandler(config);
});
afterAll(async () => {
  await mock.stop();
});

const rpc = (id: number, method: string, params: unknown = {}) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});
function post(body: unknown, headers: Record<string, string> = {}, path = "/mcp"): Request {
  return new Request(`http://levyrail.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
const auth = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` });

async function answer(r: Request): Promise<{ status: number; text: string; body: unknown }> {
  const res = await handle(r);
  const text = await res.text();
  seen.push(text);
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON (the health check)
  }
  return { status: res.status, text, body };
}
const result = (b: unknown): Record<string, unknown> =>
  (b as { result: Record<string, unknown> }).result;
const toolText = (b: unknown): string =>
  (result(b)["content"] as { text: string }[])[0]?.text ?? "";
const callTool = (key: string, name: string, args: Record<string, unknown> = {}) =>
  answer(post(rpc(1, "tools/call", { name, arguments: args }), auth(key)));

const proposal = {
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "an order" },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
};

describe("the shell", () => {
  it("serves tools/list with exactly the nine tools and no approval tool", async () => {
    const r = await answer(post(rpc(1, "tools/list"), auth(KEY_A)));
    expect(r.status).toBe(200);
    const names = (result(r.body)["tools"] as { name: string }[]).map((t) => t.name).sort();
    expect(names).toEqual([
      "check_budget",
      "get_action",
      "get_receipt",
      "get_verification",
      "list_actions",
      "propose_action",
      "report_result",
      "undo_action",
      "verify",
    ]);
  });

  it("serves initialize without a session id, and a client that omits Accept", async () => {
    const res = await handle(
      post(
        rpc(1, "initialize", {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        }),
        auth(KEY_A),
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeNull();
  });

  it("request A then request B in one process: each sees only its own key's data", async () => {
    const proposed = await callTool(KEY_A, "propose_action", proposal);
    const actionId = (JSON.parse(toolText(proposed.body)) as { action_id: string }).action_id;
    const own = await callTool(KEY_A, "get_receipt", { action_id: actionId });
    expect(result(own.body)["isError"]).toBeFalsy();
    const other = await callTool(KEY_B, "get_receipt", { action_id: actionId });
    expect(result(other.body)["isError"]).toBe(true);
    // and A again, after B: still its own key (nothing was cached from B)
    const again = await callTool(KEY_A, "get_receipt", { action_id: actionId });
    expect(result(again.body)["isError"]).toBeFalsy();
    const authorised = mock.requests.map((q) => q.headers["authorization"]);
    expect(authorised).toContain(`Bearer ${KEY_B}`);
    // every call carried the key of the request that made it, in order A, A, B, A
    const tail = authorised.slice(-3);
    expect(tail).toEqual([`Bearer ${KEY_A}`, `Bearer ${KEY_B}`, `Bearer ${KEY_A}`]);
  });

  it("does not take the key from anywhere but the Authorization header", async () => {
    const viaBody = await answer(
      post(rpc(1, "tools/call", { name: "check_budget", arguments: { api_key: KEY_A } }), {}),
    );
    expect(viaBody.status).toBe(401);
    const viaQuery = await handle(post(rpc(1, "tools/list"), {}, `/mcp?key=${KEY_A}`));
    expect(viaQuery.status).toBe(401);
    const viaHeader = await handle(post(rpc(1, "tools/list"), { "x-api-key": KEY_A }));
    expect(viaHeader.status).toBe(401);
  });

  it("answers 401 without a usable Authorization header and forwards a bad key to the API", async () => {
    const longKey = `lr_test_${"a".repeat(300)}`;
    for (const authorization of [
      undefined,
      "",
      "Bearer",
      "Bearer a b",
      "Basic abc",
      KEY_A,
      "Bearer sk-not-a-levyrail-key",
      `Bearer ${longKey}`,
    ]) {
      const r = await answer(
        post(rpc(1, "tools/list"), authorization === undefined ? {} : { authorization }),
      );
      expect(r.status, String(authorization)).toBe(401);
    }
    // a key the API does not know is the API's own 401, in the tool result, unchanged
    const r = await callTool("lr_test_notakey", "check_budget");
    expect(result(r.body)["isError"]).toBe(true);
    expect(toolText(r.body)).toContain("401");
  });

  it("refuses a foreign Origin (403) and serves a listed one and none", async () => {
    expect(
      (await handle(post(rpc(1, "tools/list"), { ...auth(KEY_A), origin: "https://evil.example" })))
        .status,
    ).toBe(403);
    expect(
      (await handle(post(rpc(1, "tools/list"), { ...auth(KEY_A), origin: "null" }))).status,
    ).toBe(403);
    expect(
      (await handle(post(rpc(1, "tools/list"), { ...auth(KEY_A), origin: ORIGIN }))).status,
    ).toBe(200);
    expect((await handle(post(rpc(1, "tools/list"), auth(KEY_A)))).status).toBe(200);
    const closed = createHttpHandler({ ...config, allowedOrigins: [] });
    const r = await closed(post(rpc(1, "tools/list"), { ...auth(KEY_A), origin: ORIGIN }));
    expect(r.status).toBe(403);
  });

  it("refuses other methods and paths, and answers the health check", async () => {
    for (const method of ["GET", "DELETE", "PUT"]) {
      const r = await handle(
        new Request("http://levyrail.test/mcp", { method, headers: auth(KEY_A) }),
      );
      expect(r.status, method).toBe(405);
    }
    expect((await answer(post(rpc(1, "tools/list"), auth(KEY_A), "/other"))).status).toBe(404);
    const health = await answer(new Request("http://levyrail.test/healthz"));
    expect(health).toMatchObject({ status: 200, text: "ok" });
    const bad = await handle(new Request("http://levyrail.test/healthz", { method: "POST" }));
    expect(bad.status).toBe(405);
  });

  it("answers 413 over 1 MiB (declared or not) and 400 for broken JSON", async () => {
    const big = "x".repeat(MAX_BODY_BYTES + 1);
    expect((await handle(post(big, auth(KEY_A)))).status).toBe(413);
    const undeclared = new Request("http://levyrail.test/mcp", {
      method: "POST",
      headers: { ...auth(KEY_A), "content-type": "application/json" },
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(big));
          c.close();
        },
      }),
      // @ts-expect-error node's fetch needs this for a stream body
      duplex: "half",
    });
    expect((await handle(undeclared)).status).toBe(413);
    expect((await handle(post("{not json", auth(KEY_A)))).status).toBe(400);
  });

  it("a request that fails inside answers 500 with no detail and no key", async () => {
    const broken = createHttpHandler({ ...config, baseUrl: "not a url" });
    const r = await broken(post(rpc(1, "tools/list"), auth(KEY_A)));
    const text = await r.text();
    seen.push(text);
    expect(r.status).toBe(500);
    expect(text).not.toContain(KEY_A);
  });

  it("the key appears in no response the entry gave", () => {
    expect(seen.length).toBeGreaterThan(10);
    for (const t of seen) {
      expect(t).not.toContain(KEY_A);
      expect(t).not.toContain(KEY_B);
    }
  });
});

describe("configuration", () => {
  it("reads the environment only, holds no key, and refuses a bad address or port", () => {
    expect(loadHttpConfig({ LEVYRAIL_API_URL: "https://api.levyrail.example" })).toEqual({
      baseUrl: "https://api.levyrail.example",
      allowedOrigins: [],
      port: 3000,
    });
    expect(
      loadHttpConfig({
        LEVYRAIL_API_URL: "http://localhost:4000",
        PORT: "8080",
        LEVYRAIL_MCP_ALLOWED_ORIGINS: " https://a.example , ,https://b.example",
      }),
    ).toMatchObject({ port: 8080, allowedOrigins: ["https://a.example", "https://b.example"] });
    for (const env of [
      {},
      { LEVYRAIL_API_URL: "http://example.com" },
      { LEVYRAIL_API_URL: "https://user:pw@api.example" },
      { LEVYRAIL_API_URL: "https://api.example", PORT: "abc" },
      { LEVYRAIL_API_URL: "https://api.example", PORT: "70000" },
    ])
      expect(() => loadHttpConfig(env)).toThrow();
  });
});

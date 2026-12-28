// The MCP server against the strict mock of the public API (tests/contract/mock), through a real
// MCP client over the in-memory transport: docs/integrations/mcp-server.md, tests 1 to 5.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@levyrail/sdk";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { createServer } from "../src/index.js";

const AGENT = mockKey("agent", 1);
const OTHER_AGENT = mockKey("agent", 2);
const MISSING = "01900000-0000-7000-8000-000000000000";

let mock: MockLevyrail;
let allowMock: MockLevyrail;
let denyMock: MockLevyrail;
let baseUrl: string;
let allowUrl: string;
let denyUrl: string;
/** Every text any tool gave back, for the key scan of test 5. */
const seen: string[] = [];

interface Text {
  readonly type: "text";
  readonly text: string;
}
interface Result {
  readonly isError?: boolean;
  readonly content: readonly Text[];
}

const sdk = (apiKey: string, url = baseUrl) =>
  createClient({ apiKey, baseUrl: url, sleep: () => Promise.resolve() });

async function connect(apiKey = AGENT, url = baseUrl) {
  const server = createServer(sdk(apiKey, url), { apiKey });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as unknown as Result;
  for (const c of r.content) seen.push(c.text);
  return r;
}
const json = (r: Result): Record<string, unknown> =>
  JSON.parse(r.content[0]?.text ?? "") as Record<string, unknown>;

const proposal = (summary: string, micros = "250000") => ({
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary },
  estimate: { amount_micros: micros, currency: "USD" },
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
});

it("a payload that JSON cannot carry is an input error: nothing is sent, and no outcome is unknown", async () => {
  // as the entry reads them from the wire: 1e400 is Infinity, which would be sent on as null
  const deep = JSON.parse("[".repeat(200_000) + "]".repeat(200_000)) as unknown;
  for (const bad of [Infinity, deep]) {
    const tool = { calls: 0 };
    const client = createClient({
      apiKey: AGENT,
      baseUrl,
      fetch: () => {
        tool.calls += 1;
        return Promise.reject(new Error("sent"));
      },
    });
    const server = createServer(client, { apiKey: AGENT });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(a), mcp.connect(b)]);
    const r = await call(mcp, "propose_action", {
      ...proposal("x"),
      type: "custom.note",
      payload: { text: bad },
    });
    expect(r.isError).toBe(true);
    expect(json(r)).toMatchObject({ code: "invalid_request", outcome_unknown: false, attempts: 0 });
    expect(r.content).toHaveLength(1);
    expect(tool.calls).toBe(0);
  }
});

beforeAll(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
  allowMock = new MockLevyrail({ decision: "ALLOW" });
  allowUrl = await allowMock.start();
  denyMock = new MockLevyrail({ decision: "DENY" });
  denyUrl = await denyMock.start();
});
afterAll(async () => {
  await mock.stop();
  await allowMock.stop();
  await denyMock.stop();
});

describe("1. tools/list", () => {
  it("lists exactly the seven tools, strict, with no tenant or key field", async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "check_budget",
      "get_action",
      "get_receipt",
      "list_actions",
      "propose_action",
      "report_result",
      "undo_action",
    ]);
    const names: string[] = [];
    const walk = (s: unknown): void => {
      if (typeof s !== "object" || s === null) return;
      const props = (s as { properties?: Record<string, unknown> }).properties;
      if (props !== undefined) {
        expect((s as { additionalProperties?: unknown }).additionalProperties).toBe(false);
        for (const [k, v] of Object.entries(props)) {
          names.push(k);
          // the payload is the action's own (an open object of the API), not a tool field
          if (k !== "payload") walk(v);
        }
      }
    };
    for (const t of tools) walk(t.inputSchema);
    expect(names).toContain("idempotency_key");
    for (const n of names)
      expect(n).not.toMatch(/org|client|agent|tenant|site|api_?key|token|credential|secret|auth/i);
  });

  it("refuses an extra field in every tool, and sends nothing", async () => {
    const client = await connect();
    const before = mock.requests.length;
    for (const [name, args] of [
      ["propose_action", { ...proposal("extra"), org_id: MISSING }],
      ["check_budget", { agent_id: MISSING }],
      ["get_receipt", { action_id: MISSING, api_key: "x" }],
    ] as const) {
      const r = await call(client, name, args);
      expect(r.isError, name).toBe(true);
    }
    const nested = await call(client, "propose_action", {
      ...proposal("extra"),
      estimate: { amount_micros: "1", currency: "USD", org: "x" },
    });
    expect(nested.isError).toBe(true);
    expect(mock.requests.length).toBe(before);
  });
});

describe("2. propose_action", () => {
  it("gives each decision's reply as the mock gave it, and says it is not permission", async () => {
    for (const [m, url, decision] of [
      [allowMock, allowUrl, "ALLOW"],
      [mock, baseUrl, "REQUIRE_APPROVAL"],
      [denyMock, denyUrl, "DENY"],
    ] as const) {
      const r = await call(await connect(AGENT, url), "propose_action", {
        ...proposal(decision),
        execution_mode: "delegated",
      });
      expect(r.isError).toBeFalsy();
      const reply = json(r);
      expect((reply.policy as { decision: string }).decision).toBe(decision);
      expect(m.actions.has(reply.action_id as string)).toBe(true);
      expect(reply.snapshot_hash).toMatch(/^[0-9a-f]{64}$/);
      const note = r.content.map((c) => c.text).join("\n");
      expect(note).toMatch(/not permission/i);
      expect(note).toContain(decision);
    }
  });

  it("replays the same key and body to the same action, refuses another body with that key", async () => {
    const client = await connect();
    const body = proposal("replay");
    const key = `mcp-test-${crypto.randomUUID()}`;
    const first = json(await call(client, "propose_action", { ...body, idempotency_key: key }));
    const again = json(await call(client, "propose_action", { ...body, idempotency_key: key }));
    expect(again.action_id).toBe(first.action_id);
    const other = await call(client, "propose_action", {
      ...proposal("another body"),
      idempotency_key: key,
    });
    expect(other.isError).toBe(true);
    const e = json(other);
    expect([e.code, e.status, e.outcome_unknown, e.idempotency_key]).toEqual([
      "idempotency_key_mismatch",
      409,
      false,
      key,
    ]);
  });

  it("makes a new key for every call without one", async () => {
    const client = await connect();
    const body = proposal("same body, two proposals");
    const a = await call(client, "propose_action", body);
    const b = await call(client, "propose_action", body);
    expect([a.isError, b.isError]).toEqual([undefined, undefined]);
    expect(json(a).action_id).not.toBe(json(b).action_id);
    const keys = mock.requests
      .filter((r) => r.method === "POST" && r.path === "/v1/actions")
      .slice(-2)
      .map((r) => r.headers["idempotency-key"]);
    expect(keys[0]).toBeDefined();
    expect(keys[1]).not.toBe(keys[0]);
  });
});

describe("3. check_budget and get_receipt", () => {
  it("gives the API's reply untouched", async () => {
    const client = await connect();
    const direct = sdk(AGENT);
    expect(json(await call(client, "check_budget"))).toEqual(await direct.budget.get());
    expect(json(await call(client, "check_budget", { currency: "USD" }))).toEqual(
      await direct.budget.get({ currency: "USD" }),
    );
    const p = json(await call(client, "propose_action", proposal("receipt")));
    const r = await call(client, "get_receipt", { action_id: p.action_id });
    expect(r.isError).toBeFalsy();
    expect(json(r)).toEqual(await direct.actions.receipt(p.action_id as string));
  });

  it("gives an unknown id and another tenant's id as an error with the API's code", async () => {
    const theirs = json(await call(await connect(OTHER_AGENT), "propose_action", proposal("x")));
    const client = await connect();
    for (const id of [MISSING, theirs.action_id]) {
      const r = await call(client, "get_receipt", { action_id: id });
      expect(r.isError).toBe(true);
      const e = json(r);
      expect([e.code, e.status, e.outcome_unknown, e.idempotency_key]).toEqual([
        "not_found",
        404,
        false,
        null,
      ]);
    }
    const bad = await call(client, "check_budget", { currency: "usd" });
    expect(bad.isError).toBe(true);
  });
});

describe("4. unknown outcome", () => {
  it("reports the key to repeat with, and the repeat gets the stored action", async () => {
    const client = await connect();
    const before = mock.actions.size;
    // every attempt of the SDK (1 + 2 retries) is done by the mock and its answer lost
    mock.inject({ match: /^POST \/v1\/actions$/, fault: "drop_after", times: 3 });
    const body = proposal("answer lost");
    const r = await call(client, "propose_action", body);
    expect(r.isError).toBe(true);
    const e = json(r);
    expect(e.outcome_unknown).toBe(true);
    expect(e.status).toBeNull();
    expect(e.attempts).toBe(3);
    expect(typeof e.idempotency_key).toBe("string");
    const text = r.content.map((c) => c.text).join("\n");
    expect(text).toMatch(/same idempotency_key/i);
    const again = await call(client, "propose_action", {
      ...body,
      idempotency_key: e.idempotency_key,
    });
    expect(again.isError).toBeFalsy();
    expect(mock.actions.has(json(again).action_id as string)).toBe(true);
    expect(mock.actions.size).toBe(before + 1);
  });
});

describe("errors", () => {
  it("passes Retry-After, a timeout and the field errors on, and names a refusal of the SDK", async () => {
    const client = await connect();
    mock.inject({ match: /^GET \/v1\/budget$/, fault: "429", times: 3 });
    const limited = json(await call(client, "check_budget"));
    expect([limited.code, limited.status, limited.retry_after_seconds]).toEqual([
      "rate_limited",
      429,
      1,
    ]);
    mock.inject({ match: /^GET \/v1\/budget$/, fault: "slow" });
    const slow = createServer(
      createClient({ apiKey: AGENT, baseUrl, timeoutMs: 50, maxRetries: 0 }),
      { apiKey: AGENT },
    );
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([slow.connect(a), c.connect(b)]);
    const timedOut = json(await call(c, "check_budget"));
    expect([timedOut.code, timedOut.status, timedOut.outcome_unknown]).toEqual([
      "timeout",
      null,
      false,
    ]);
    const invalid = json(
      await call(client, "propose_action", { ...proposal("bad"), type: "Not A Type" }),
    );
    expect(invalid.code).toBe("validation_failed");
    expect(Array.isArray(invalid.errors)).toBe(true);
    const refusing = createServer(
      { ...sdk(AGENT), budget: { get: () => Promise.reject(new TypeError("refused")) } },
      { apiKey: AGENT },
    );
    const [x, y] = InMemoryTransport.createLinkedPair();
    const d = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([refusing.connect(x), d.connect(y)]);
    expect(json(await call(d, "check_budget"))).toEqual({
      code: "invalid_request",
      status: null,
      retryable: false,
      outcome_unknown: false,
      attempts: 0,
      idempotency_key: null,
    });
  });
});

describe("5. the key", () => {
  it("is in no result and no error, even when the API's error text holds it", async () => {
    const client = await connect();
    // a field named like the key: the API's error names it in `errors[].path`
    const r = await call(client, "propose_action", {
      ...proposal("leak"),
      payload: { ...proposal("leak").payload, [AGENT]: "x" },
    });
    expect(r.isError).toBe(true);
    expect(json(r).code).toBe("invalid_payload");
    expect(seen.length).toBeGreaterThan(20);
    for (const text of seen) {
      expect(text).not.toContain(AGENT);
      expect(text).not.toContain(OTHER_AGENT);
    }
  });
});

// The review findings of LEV-016 2/2: a reply the server did not expect, the time one tool call may
// take, `__proto__` in the input, the shape of the key, and the forms of the key that are redacted.
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createClient, type LevyrailClient } from "@levyrail/sdk";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import {
  CALL_LIMITS,
  ConfigError,
  createServer,
  loadConfig,
  redact,
  worstCaseMs,
} from "../src/index.js";

const AGENT = mockKey("agent", 1);
const ID = "01900000-0000-7000-8000-000000000000";

interface Result {
  readonly isError?: boolean;
  readonly content: readonly { readonly text: string }[];
}

let mock: MockLevyrail;
let baseUrl: string;
beforeAll(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});
afterEach(() => {
  vi.useRealTimers();
});

async function connect(client: LevyrailClient) {
  const server = createServer(client, { apiKey: AGENT });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), c.connect(b)]);
  return c;
}
const call = async (c: Client, name: string, args: Record<string, unknown>) =>
  (await c.callTool({ name, arguments: args })) as unknown as Result;
const json = (r: Result) => JSON.parse(r.content[0]?.text ?? "") as Record<string, unknown>;
const sdk = () => createClient({ apiKey: AGENT, baseUrl, sleep: () => Promise.resolve() });
/** The SDK client with `propose` replaced. */
const proposing = (propose: () => Promise<unknown>): LevyrailClient => {
  const real = sdk();
  return { ...real, actions: { ...real.actions, propose } } as unknown as LevyrailClient;
};
const proposal = {
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "review" },
  estimate: { amount_micros: "1", currency: "USD" },
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
};

describe("finding 1: a reply that was received is never reported as a refusal", () => {
  it.each([
    ["no policy", { action_id: ID }],
    ["a null policy", { action_id: ID, policy: null }],
    ["a decision outside the three", { action_id: ID, policy: { decision: "MAYBE" } }],
    ["null", null],
  ])("gives the reply with %s as a result that claims no decision", async (_, reply) => {
    const r = await call(
      await connect(proposing(() => Promise.resolve(reply))),
      "propose_action",
      proposal,
    );
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(r.content[0]?.text ?? "")).toEqual(reply);
    const note = r.content.map((c) => c.text).join("\n");
    expect(note).toMatch(/no decision known: treat as not allowed/i);
    expect(note).not.toContain("undefined");
    expect(note).not.toMatch(/\b(ALLOW|REQUIRE_APPROVAL|DENY):/);
  });

  it("reports an unknown throw of a proposal as an unknown outcome with its key", async () => {
    const r = await call(
      await connect(proposing(() => Promise.reject(new Error("lost")))),
      "propose_action",
      { ...proposal, idempotency_key: "review-key-1" },
    );
    expect(r.isError).toBe(true);
    const e = json(r);
    expect([e.outcome_unknown, e.idempotency_key, e.status]).toEqual([true, "review-key-1", null]);
    expect(e.code).not.toBe("invalid_request");
    expect(r.content.map((c) => c.text).join("\n")).toMatch(/same idempotency_key/i);
  });

  it("keeps invalid_request for a refusal of the SDK before sending", async () => {
    const r = await call(
      await connect(proposing(() => Promise.reject(new TypeError("refused")))),
      "propose_action",
      proposal,
    );
    const e = json(r);
    expect([e.code, e.outcome_unknown]).toEqual(["invalid_request", false]);
  });
});

describe("finding 2: one tool call ends before the MCP client's request timeout", () => {
  let hang: Server;
  let hangUrl: string;
  beforeAll(async () => {
    // takes every request and never answers it
    hang = createHttpServer(() => undefined);
    await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
    hangUrl = `http://127.0.0.1:${String((hang.address() as AddressInfo).port)}`;
  });
  afterAll(async () => {
    hang.closeAllConnections();
    await new Promise((r) => hang.close(r));
  });

  it("has a worst case under the default, with room to spare", () => {
    expect(worstCaseMs(CALL_LIMITS)).toBe(
      (CALL_LIMITS.maxRetries + 1) * CALL_LIMITS.timeoutMs +
        CALL_LIMITS.maxRetries * CALL_LIMITS.maxWaitMs,
    );
    expect(worstCaseMs(CALL_LIMITS)).toBeLessThanOrEqual(DEFAULT_REQUEST_TIMEOUT_MSEC - 20_000);
  });

  it("gives the key of a POST that hangs, within the worst case", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { client } = loadConfig({ LEVYRAIL_API_URL: hangUrl, LEVYRAIL_API_KEY: AGENT });
    const c = await connect(client);
    const start = Date.now();
    let settled: Result | Error | undefined;
    call(c, "propose_action", proposal).then(
      (r) => (settled = r),
      (e: unknown) => (settled = e as Error),
    );
    while (settled === undefined) {
      await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(250);
    }
    const elapsed = Date.now() - start;
    expect(settled).not.toBeInstanceOf(Error); // the MCP client did not time out
    const e = json(settled as Result);
    expect([e.code, e.outcome_unknown, e.attempts]).toEqual([
      "timeout",
      true,
      CALL_LIMITS.maxRetries + 1,
    ]);
    expect(typeof e.idempotency_key).toBe("string");
    expect(elapsed).toBeLessThanOrEqual(worstCaseMs(CALL_LIMITS));
    expect(elapsed).toBeLessThan(DEFAULT_REQUEST_TIMEOUT_MSEC);
  }, 30_000);
});

describe("finding 3: __proto__ in the input", () => {
  it("refuses it in the payload and at the top, and sends nothing", async () => {
    const c = await connect(sdk());
    const before = mock.requests.length;
    const raw = (payload: string, extra = "") =>
      JSON.parse(
        `{"type":"http.request","payload":${payload},"estimate":{"amount_micros":"1","currency":"USD"},` +
          `"expires_at":"${proposal.expires_at}"${extra}}`,
      ) as Record<string, unknown>;
    const r = await call(c, "propose_action", raw('{"__proto__":{"p":1},"k":2}'));
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toContain("__proto__");
    expect(mock.requests.length).toBe(before);
    // At the top, the MCP SDK's own request schema drops an own `__proto__` of `arguments` before
    // any tool schema sees it: it cannot be refused there, and nothing of it is ever sent (the body
    // is built from the tool's fields alone).
    const top = await call(
      c,
      "propose_action",
      raw(
        `{"method":"POST","url":"https://api.example.com/x","summary":"top"}`,
        ',"__proto__":{"q":1}',
      ),
    );
    expect(top.isError).toBeFalsy();
    const sent = mock.requests.at(-1);
    expect(JSON.stringify(sent?.body)).not.toContain('"q"');
    expect(Object.hasOwn(sent?.body as object, "__proto__")).toBe(false);
    // other names are the payload's own
    const ok = await call(c, "propose_action", {
      ...proposal,
      payload: { ...proposal.payload, constructor: "x" },
    });
    expect(json(ok).code ?? "sent").not.toBe("invalid_request");
    expect(mock.requests.length).toBe(before + 2);
  });
});

describe("finding 4: the key has the documented shape", () => {
  it.each(["a", "lr_prod_abc", "lr_test_", "sk-abc"])("refuses %j", (key) => {
    let error: unknown;
    try {
      loadConfig({ LEVYRAIL_API_URL: "https://api.levyrail.com", LEVYRAIL_API_KEY: key });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("LEVYRAIL_API_KEY");
    if (key.length > 1) expect((error as Error).message).not.toContain(key);
  });
});

describe("finding 5: every written form of the key is redacted", () => {
  const key = "lr_test_a/b~c%d";
  it.each([
    ["as it is", key],
    ["JSON-escaped", JSON.stringify(key).slice(1, -1)],
    ["as a JSON pointer token", "lr_test_a~1b~0c%d"],
    ["URL-encoded", encodeURIComponent(key)],
  ])("redacts it %s", (_, form) => {
    const out = redact(`at /payload/${form}: unknown`, key);
    expect(out).not.toContain(form);
    expect(out).toContain("[redacted]");
  });
  it("leaves a text without it alone", () => {
    expect(redact('{"a":"lr_test_other"}', key)).toBe('{"a":"lr_test_other"}');
  });
});

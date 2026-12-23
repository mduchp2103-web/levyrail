// `report_result`: docs/integrations/mcp-server.md, "The fourth tool". In process, the SDK, the strict
// mock of the public API (tests/contract/mock) and a real MCP client over the in-memory transport.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LevyrailError, createClient, type LevyrailClient } from "@levyrail/sdk";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { createServer } from "../src/index.js";

const AGENT = mockKey("agent", 1);
const OTHER = mockKey("agent", 2);
const MISSING = "01900000-0000-7000-8000-000000000000";

let allow: MockLevyrail;
let allowUrl: string;
let ask: MockLevyrail;
let askUrl: string;
let clock = Date.parse("2030-01-01T00:00:00Z");
let timed: MockLevyrail;
let timedUrl: string;
/** Every text any tool gave back, for the token scan. */
const seen: string[] = [];

interface Result {
  readonly isError?: boolean;
  readonly content: readonly { readonly text: string }[];
}

const sdk = (apiKey: string, baseUrl: string) =>
  createClient({ apiKey, baseUrl, sleep: () => Promise.resolve() });

async function connect(apiKey: string, url: string) {
  const server = createServer(sdk(apiKey, url), { apiKey });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
async function call(client: Client, name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as unknown as Result;
  for (const c of r.content) seen.push(c.text);
  return r;
}
const json = (r: Result): Record<string, unknown> =>
  JSON.parse(r.content[0]?.text ?? "") as Record<string, unknown>;

/** An action the mock's policy allowed: AUTHORIZED, nothing executed. */
async function authorized(url: string, key = AGENT, summary = "order", now = Date.now()) {
  const reply = await sdk(key, url).actions.propose(
    {
      type: "http.request",
      payload: { method: "POST", url: "https://api.example.com/v1/orders", summary },
      estimate: { amount_micros: "250000", currency: "USD" },
      expires_at: new Date(now + 86_400_000).toISOString(),
    },
    {},
  );
  return reply.action_id;
}
const tokenOf = (m: MockLevyrail, id: string) => m.actions.get(id)?.token?.answer.execution_token;
const posts = (m: MockLevyrail, re: RegExp) => m.requests.filter((r) => re.test(r.path)).length;

beforeAll(async () => {
  allow = new MockLevyrail({ decision: "ALLOW" });
  allowUrl = await allow.start();
  ask = new MockLevyrail({ decision: "REQUIRE_APPROVAL" });
  askUrl = await ask.start();
  timed = new MockLevyrail({ decision: "ALLOW", now: () => new Date(clock) });
  timedUrl = await timed.start();
});
afterAll(async () => {
  await Promise.all([allow.stop(), ask.stop(), timed.stop()]);
});

describe("tools/list", () => {
  it("lists report_result with a strict input that has no token and no ttl field", async () => {
    const { tools } = await (await connect(AGENT, allowUrl)).listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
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
    const t = tools.find((x) => x.name === "report_result");
    expect(Object.keys((t?.inputSchema as { properties: object }).properties)).toEqual([
      "action_id",
      "outcome",
      "external_action_id",
      "cost",
    ]);
    expect((t?.inputSchema as { additionalProperties?: unknown }).additionalProperties).toBe(false);
  });
});

describe("one call: token, then report", () => {
  it("reports an authorized action as SUCCEEDED, self-reported, and never shows the token", async () => {
    const id = await authorized(allowUrl);
    const client = await connect(AGENT, allowUrl);
    const r = await call(client, "report_result", { action_id: id, outcome: "succeeded" });
    expect(r.isError).toBeFalsy();
    expect(json(r)).toMatchObject({
      action_id: id,
      execution_status: "SUCCEEDED",
      evidence_level: "self_reported",
      late: false,
      cost: { state: "unknown" },
    });
    const token = tokenOf(allow, id);
    expect(token).toBeTruthy();
    expect(r.content.map((c) => c.text).join("\n")).not.toContain(token);
  });

  it("makes both keys from the action: the same call twice issues one token and stores one report", async () => {
    const id = await authorized(allowUrl, AGENT, "twice");
    const client = await connect(AGENT, allowUrl);
    const args = { action_id: id, outcome: "succeeded", external_action_id: "ext-9" };
    const a = await call(client, "report_result", args);
    const b = await call(client, "report_result", args);
    expect(a.isError).toBeFalsy();
    expect(json(b)).toEqual(json(a));
    const tokenCalls = allow.requests.filter((r) => r.path === `/v1/actions/${id}/execution-token`);
    const resultCalls = allow.requests.filter((r) => r.path === `/v1/actions/${id}/result`);
    // four requests, two replays: the keys are the same each time
    expect(tokenCalls.map((r) => r.headers["idempotency-key"])).toEqual([
      `"mcp-token-${id}"`,
      `"mcp-token-${id}"`,
    ]);
    expect(resultCalls.map((r) => r.headers["idempotency-key"])).toEqual([
      `"mcp-result-${id}"`,
      `"mcp-result-${id}"`,
    ]);
    expect(allow.actions.get(id)?.events.filter((e) => e.to === "DISPATCHING")).toHaveLength(1);
    expect(allow.actions.get(id)?.reported?.external_action_id).toBe("ext-9");
  });

  it("sends a reported cost as the strings it was given", async () => {
    const id = await authorized(allowUrl, AGENT, "cost");
    const client = await connect(AGENT, allowUrl);
    const items = [{ provider_id: "acme", provider_request_id: "r-1", amount_micros: "120000" }];
    const r = await call(client, "report_result", {
      action_id: id,
      outcome: "succeeded",
      cost: { state: "reported", items },
    });
    expect(r.isError).toBeFalsy();
    expect(json(r).cost).toMatchObject({ state: "reported", items: [{ amount_micros: "120000" }] });
  });

  it("is the API's idempotency_key_mismatch when the same call changes outcome or cost", async () => {
    const id = await authorized(allowUrl, AGENT, "mismatch");
    const client = await connect(AGENT, allowUrl);
    await call(client, "report_result", { action_id: id, outcome: "succeeded" });
    const r = await call(client, "report_result", { action_id: id, outcome: "failed" });
    expect(r.isError).toBe(true);
    expect(json(r)).toMatchObject({ code: "idempotency_key_mismatch", step: "report" });
    expect(allow.actions.get(id)?.reported?.outcome).toBe("succeeded");
  });
});

describe("late", () => {
  it("is `late: true` when the permission had expired, and does not conclude the action", async () => {
    const id = await authorized(timedUrl, AGENT, "late", clock);
    // the token was issued by the same keys this tool uses, then the 600 s ran out
    await sdk(AGENT, timedUrl).actions.issueExecutionToken(id, undefined, {
      idempotencyKey: `mcp-token-${id}`,
    });
    clock += 11 * 60_000;
    const client = await connect(AGENT, timedUrl);
    const r = await call(client, "report_result", { action_id: id, outcome: "succeeded" });
    expect(r.isError).toBeFalsy();
    expect(json(r)).toMatchObject({ late: true, evidence_level: "self_reported" });
    expect(json(r).execution_status).not.toBe("SUCCEEDED");
  });
});

describe("refusals are the API's own, and report nothing", () => {
  it("an action no one approved: action_not_executable at the token step, no report sent", async () => {
    const id = await authorized(askUrl);
    const client = await connect(AGENT, askUrl);
    const r = await call(client, "report_result", { action_id: id, outcome: "succeeded" });
    expect(r.isError).toBe(true);
    expect(json(r)).toMatchObject({ code: "action_not_executable", step: "token" });
    expect(posts(ask, /\/result$/)).toBe(0);
  });

  it("another tenant's id is a plain 404 at the token step", async () => {
    const id = await authorized(allowUrl, AGENT, "theirs");
    const client = await connect(OTHER, allowUrl);
    const r = await call(client, "report_result", { action_id: id, outcome: "succeeded" });
    expect(r.isError).toBe(true);
    expect(json(r)).toMatchObject({ code: "not_found", step: "token" });
    expect(tokenOf(allow, id)).toBeUndefined();
  });

  it("a blocked budget gate refuses the token and the tool reports nothing", async () => {
    const m = new MockLevyrail({
      decision: "ALLOW",
      budget: { currency: "USD", limitMicros: 1_000_000n },
    });
    const url = await m.start();
    try {
      const first = await authorized(url, AGENT, "one");
      const second = await authorized(url, AGENT, "two");
      const client = await connect(AGENT, url);
      await call(client, "report_result", {
        action_id: first,
        outcome: "succeeded",
        cost: {
          state: "reported",
          items: [{ provider_id: "acme", provider_request_id: "r", amount_micros: "999999" }],
        },
      });
      const r = await call(client, "report_result", { action_id: second, outcome: "succeeded" });
      expect(r.isError).toBe(true);
      expect(json(r)).toMatchObject({ code: "budget_blocked", step: "token" });
      expect(posts(m, new RegExp(`${second}/result$`))).toBe(0);
    } finally {
      await m.stop();
    }
  });

  it("a token issued under another key is token_already_issued: nothing is reported", async () => {
    const id = await authorized(allowUrl, AGENT, "other key");
    await sdk(AGENT, allowUrl).actions.issueExecutionToken(id, undefined, {
      idempotencyKey: "someone-else",
    });
    const client = await connect(AGENT, allowUrl);
    const r = await call(client, "report_result", { action_id: id, outcome: "succeeded" });
    expect(json(r)).toMatchObject({ code: "token_already_issued", step: "token" });
    expect(allow.actions.get(id)?.report).toBeUndefined();
  });

  it("a result reported under another key is result_already_reported", async () => {
    const id = await authorized(allowUrl, AGENT, "reported elsewhere");
    const s = sdk(AGENT, allowUrl);
    const t = await s.actions.issueExecutionToken(id, undefined, {
      idempotencyKey: `mcp-token-${id}`,
    });
    await s.actions.reportResult(
      id,
      { execution_token: t.execution_token, outcome: "failed", cost: { state: "unknown" } },
      { idempotencyKey: "someone-else" },
    );
    const client = await connect(AGENT, allowUrl);
    const r = await call(client, "report_result", { action_id: id, outcome: "succeeded" });
    expect(json(r)).toMatchObject({ code: "result_already_reported", step: "report" });
    expect(allow.actions.get(id)?.reported?.outcome).toBe("failed");
  });
});

describe("the unknown outcome names the step", () => {
  it("a lost answer to the report: same call, same input, and the mock stored one report", async () => {
    const id = await authorized(allowUrl, AGENT, "lost");
    const client = await connect(AGENT, allowUrl);
    allow.inject({
      match: new RegExp(`^POST /v1/actions/${id}/result$`),
      fault: "drop_after",
      times: 3,
    });
    const args = { action_id: id, outcome: "succeeded" };
    const r = await call(client, "report_result", args);
    expect(r.isError).toBe(true);
    expect(json(r)).toMatchObject({ outcome_unknown: true, step: "report" });
    const text = r.content.map((c) => c.text).join("\n");
    expect(text).toMatch(/report step is unknown/);
    expect(text).toMatch(/same input/);
    expect(text).not.toMatch(/idempotency_key/i.source === "" ? "" : /new proposal/);
    const token = tokenOf(allow, id);
    expect(token).toBeTruthy();
    expect(text).not.toContain(token);
    const again = await call(client, "report_result", args);
    expect(again.isError).toBeFalsy();
    expect(json(again).execution_status).toBe("SUCCEEDED");
    expect(allow.actions.get(id)?.events.filter((e) => e.to === "SUCCEEDED")).toHaveLength(1);
  });

  it("a lost answer to the token: the step is token, and the repeat gets the same token", async () => {
    const id = await authorized(allowUrl, AGENT, "lost token");
    const client = await connect(AGENT, allowUrl);
    allow.inject({
      match: new RegExp(`^POST /v1/actions/${id}/execution-token$`),
      fault: "drop_after",
      times: 3,
    });
    const r = await call(client, "report_result", { action_id: id, outcome: "succeeded" });
    expect(json(r)).toMatchObject({ outcome_unknown: true, step: "token" });
    expect(r.content.map((c) => c.text).join("\n")).toMatch(/token step is unknown/);
    const again = await call(client, "report_result", { action_id: id, outcome: "succeeded" });
    expect(again.isError).toBeFalsy();
  });
});

describe("inputs are refused before any request", () => {
  it.each([
    ["a token field", { execution_token: "x" }],
    ["a ttl", { ttl_seconds: 60 }],
    ["an x402 block", { x402: {} }],
    ["an outcome of its own", { outcome: "done" }],
    ["an external id with a space", { external_action_id: "has space" }],
    ["items with state unknown", { cost: { state: "unknown", items: [] } }],
    ["reported without items", { cost: { state: "reported" } }],
    [
      "an amount that is a JSON number",
      {
        cost: {
          state: "reported",
          items: [{ provider_id: "a", provider_request_id: "r", amount_micros: 120000 }],
        },
      },
    ],
    [
      "an amount above 2^63-1",
      {
        cost: {
          state: "reported",
          items: [
            { provider_id: "a", provider_request_id: "r", amount_micros: "9223372036854775808" },
          ],
        },
      },
    ],
    [
      "more than 50 items",
      {
        cost: {
          state: "reported",
          items: Array.from({ length: 51 }, (_, i) => ({
            provider_id: "a",
            provider_request_id: `r${String(i)}`,
            amount_micros: "1",
          })),
        },
      },
    ],
  ])("refuses %s", async (_, extra) => {
    const client = await connect(AGENT, allowUrl);
    const before = allow.requests.length;
    const r = await call(client, "report_result", {
      action_id: MISSING,
      outcome: "succeeded",
      ...extra,
    });
    expect(r.isError).toBe(true);
    expect(allow.requests.length).toBe(before);
  });
});

describe("the token is taken out of an answer that echoes it", () => {
  it("in the error's fields, in every written form", async () => {
    const token = "tok/a~b+" + "Q".repeat(24);
    const echo = `bad ${token} ${encodeURIComponent(token)} ${token.replaceAll("~", "~0").replaceAll("/", "~1")}`;
    const stub = {
      actions: {
        issueExecutionToken: () => Promise.resolve({ execution_token: token }),
        reportResult: () =>
          Promise.reject(
            new LevyrailError({
              status: 422,
              code: "validation_failed",
              retryable: false,
              attempts: 1,
              errors: [{ path: `/execution_token/${token}`, message: echo }],
            }),
          ),
      },
    } as unknown as LevyrailClient;
    const server = createServer(stub, { apiKey: AGENT });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = await call(client, "report_result", { action_id: MISSING, outcome: "succeeded" });
    expect(r.isError).toBe(true);
    const text = r.content.map((c) => c.text).join("\n");
    expect(json(r)).toMatchObject({ code: "validation_failed", step: "report" });
    expect(text).toContain("[redacted]");
    for (const form of [token, encodeURIComponent(token), "tok~1a~0b+" + "Q".repeat(24)])
      expect(text).not.toContain(form);
  });
});

describe("the token appears nowhere", () => {
  it("is in no text of any call above, whatever its form", () => {
    const tokens = [...allow.actions.values(), ...timed.actions.values()]
      .map((a) => a.token?.answer.execution_token)
      .filter((t): t is string => t !== undefined);
    expect(tokens.length).toBeGreaterThan(3);
    for (const t of tokens) for (const s of seen) expect(s).not.toContain(t);
  });
});

// The six tools' calls (ADR-024 §2.2), stated once for the MCP server and the AgentKit provider. Over
// a stub client: what each call sends, the texts it answers, and that no text holds the key or the
// token. The MCP server's tests run the same calls through a real MCP client and the strict mock.
import { describe, expect, it } from "vitest";
import {
  LevyrailError,
  LevyrailNetworkError,
  TOOL_DESCRIPTIONS,
  TOOL_INPUTS,
  createToolCalls,
  redact,
  type LevyrailClient,
} from "../src/index.js";

const KEY = "lr_test_0123456789abcdefghijklmnopqrstuv";
const ID = "0190A000-0000-7000-8000-00000000000A";
const id = ID.toLowerCase();
const TOKEN = "lrx_token~/ä";

type Call = readonly [string, ...unknown[]];

/** A client whose every method records its arguments and answers what `answers` gives. */
function stub(answers: Record<string, (...args: unknown[]) => unknown>) {
  const calls: Call[] = [];
  const method =
    (name: string) =>
    (...args: unknown[]): Promise<unknown> => {
      calls.push([name, ...args]);
      const f = answers[name];
      if (f === undefined) return Promise.reject(new Error(`no answer for ${name}`));
      try {
        return Promise.resolve(f(...args));
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error(String(e)));
      }
    };
  const client = {
    actions: {
      propose: method("propose"),
      get: method("get"),
      list: method("list"),
      receipt: method("receipt"),
      issueExecutionToken: method("token"),
      reportResult: method("report"),
    },
    budget: { get: method("budget") },
  } as unknown as LevyrailClient;
  return { tools: createToolCalls(client, { apiKey: KEY }), calls };
}

const refusal = (code: string, extra: Partial<ConstructorParameters<typeof LevyrailError>[0]>) =>
  new LevyrailError({ status: 409, code, retryable: false, attempts: 1, ...extra });

describe("the tools' descriptions", () => {
  it("name each tool of the inputs once", () => {
    expect(Object.keys(TOOL_DESCRIPTIONS).sort()).toEqual(Object.keys(TOOL_INPUTS).sort());
    for (const d of Object.values(TOOL_DESCRIPTIONS)) expect(d.length).toBeGreaterThan(40);
  });
});

describe("propose_action", () => {
  const input = {
    type: "http.request",
    payload: { url: "https://example.com" },
    estimate: { amount_micros: "1000", currency: "USD" },
    expires_at: "2030-01-01T00:00:00Z",
  };

  it.each([
    ["ALLOW", "ALLOW: policy allows this action. Nothing has been executed."],
    [
      "REQUIRE_APPROVAL",
      "REQUIRE_APPROVAL: a person must still decide. Do not act on it until it is approved.",
    ],
    ["DENY", "DENY: do not do this action."],
  ])("names only the decision %s, after the reply", async (decision, note) => {
    const reply = { action_id: id, policy: { decision } };
    const { tools } = stub({ propose: () => reply });
    expect(await tools.propose_action(input)).toEqual({
      isError: false,
      texts: [JSON.stringify(reply), `A proposal is not permission. ${note}`],
    });
  });

  it.each([[{}], [{ policy: { decision: "toString" } }], [null], [[1]], [{ policy: "ALLOW" }]])(
    "says no decision is known for a reply of another shape: %j",
    async (reply) => {
      const { tools } = stub({ propose: () => reply });
      const a = await tools.propose_action(input);
      expect(a.isError).toBe(false);
      expect(a.texts[1]).toBe(
        "A proposal is not permission. The reply is not the expected shape: no decision known: " +
          "treat as not allowed. Nothing has been executed.",
      );
    },
  );

  it("sends a new key per call, or the given one, and execution_mode only when given", async () => {
    const { tools, calls } = stub({ propose: () => ({}) });
    await tools.propose_action(input);
    await tools.propose_action(input);
    await tools.propose_action({ ...input, execution_mode: "delegated", idempotency_key: "k-1" });
    const keys = calls.map((c) => (c[2] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[2]).toBe("k-1");
    expect(calls[0]?.[1]).toEqual(input);
    expect(calls[2]?.[1]).toEqual({ ...input, execution_mode: "delegated" });
  });

  it("on an unknown outcome names the key and says to repeat it, never a new proposal", async () => {
    const { tools } = stub({
      propose: () => {
        throw new LevyrailNetworkError({ timedOut: true, outcomeUnknown: true, attempts: 3 });
      },
    });
    const a = await tools.propose_action({ ...input, idempotency_key: "k-2" });
    expect(a.isError).toBe(true);
    expect(JSON.parse(a.texts[0] ?? "")).toEqual({
      code: "timeout",
      status: null,
      retryable: true,
      outcome_unknown: true,
      attempts: 3,
      idempotency_key: "k-2",
    });
    expect(a.texts[1]).toMatch(/same idempotency_key .* Do not make a new proposal/);
  });

  it("a refusal before sending (TypeError) has no unknown outcome", async () => {
    const { tools } = stub({
      propose: () => {
        throw new TypeError("bad input");
      },
    });
    const a = await tools.propose_action({ ...input, idempotency_key: "k-3" });
    expect(JSON.parse(a.texts[0] ?? "")).toEqual({
      code: "invalid_request",
      status: null,
      retryable: false,
      outcome_unknown: false,
      attempts: 0,
      idempotency_key: "k-3",
    });
    expect(a.texts).toHaveLength(1);
  });

  it("any other error after a keyed call may have created it (rule 5)", async () => {
    const { tools } = stub({ propose: () => Promise.reject(new Error("socket")) });
    const a = await tools.propose_action({ ...input, idempotency_key: "k-4" });
    expect(JSON.parse(a.texts[0] ?? "")).toMatchObject({
      code: "unknown_error",
      outcome_unknown: true,
      attempts: null,
    });
    expect(a.texts).toHaveLength(2);
  });
});

describe("the reading tools", () => {
  it("send what they are given and answer the reply as JSON, with no note", async () => {
    const { tools, calls } = stub({
      budget: () => ({ remaining_micros: "5" }),
      receipt: () => ({ receipt: 1 }),
      get: () => undefined,
      list: () => ({ items: [] }),
    });
    expect(await tools.check_budget({})).toEqual({
      isError: false,
      texts: ['{"remaining_micros":"5"}'],
    });
    await tools.check_budget({ currency: "EUR" });
    expect((await tools.get_receipt({ action_id: id })).texts).toEqual(['{"receipt":1}']);
    expect((await tools.get_action({ action_id: id })).texts).toEqual(["null"]);
    await tools.list_actions({});
    // a filter that is absent is not sent, not even as undefined
    await tools.list_actions({ approval_status: "PENDING", limit: 2, cursor: undefined } as never);
    expect(calls).toStrictEqual([
      ["budget", {}],
      ["budget", { currency: "EUR" }],
      ["receipt", id],
      ["get", id],
      ["list", {}],
      ["list", { limit: 2, authorization_status: "PENDING" }],
    ]);
  });

  it("answer the API's refusal with every member the spec lists, and no note", async () => {
    const { tools } = stub({
      budget: () => {
        throw refusal("kill_switch_active", {
          status: 403,
          scope: "org",
          limit: "10",
          held: "2",
          retryAfterSeconds: 5,
          errors: [{ path: "/currency", code: "invalid" }] as never,
          idempotencyKey: "from-error",
        });
      },
    });
    const a = await tools.check_budget({});
    expect(a.isError).toBe(true);
    expect(JSON.parse(a.texts[0] ?? "")).toEqual({
      code: "kill_switch_active",
      status: 403,
      retryable: false,
      outcome_unknown: false,
      attempts: 1,
      idempotency_key: "from-error",
      retry_after_seconds: 5,
      errors: [{ path: "/currency", code: "invalid" }],
      scope: "org",
      limit: "10",
      held: "2",
    });
    expect(a.texts).toHaveLength(1);
  });

  it("a network error on a read is not an unknown outcome to repeat", async () => {
    const { tools } = stub({
      get: () => {
        throw new LevyrailNetworkError({ timedOut: false, outcomeUnknown: false, attempts: 2 });
      },
    });
    const a = await tools.get_action({ action_id: id });
    expect(JSON.parse(a.texts[0] ?? "")).toMatchObject({ code: "network_error", attempts: 2 });
    expect(a.texts).toHaveLength(1);
  });
});

describe("a read has no outcome to repeat", () => {
  const failing = (error: Error) =>
    stub({
      receipt: () => {
        throw error;
      },
    }).tools;

  it("a network error on a read gives no note to repeat it", async () => {
    const e = new LevyrailNetworkError({ timedOut: true, outcomeUnknown: true, attempts: 3 });
    const a = await failing(e).get_receipt({ action_id: id });
    expect(a.isError).toBe(true);
    expect(a.texts).toHaveLength(1);
    expect(JSON.parse(a.texts[0] ?? "")).toMatchObject({ idempotency_key: null });
  });

  it("any other error on a read is not an unknown outcome", async () => {
    const a = await failing(new Error("socket")).get_receipt({ action_id: id });
    expect(a.texts).toHaveLength(1);
    expect(JSON.parse(a.texts[0] ?? "")).toMatchObject({
      code: "unknown_error",
      outcome_unknown: false,
      idempotency_key: null,
    });
  });
});

describe("report_result", () => {
  const report = () => ({ ok: true, token: TOKEN });

  it("asks for the token and reports with keys taken from the action, cost unknown by default", async () => {
    const { tools, calls } = stub({ token: () => ({ execution_token: TOKEN }), report });
    const a = await tools.report_result({ action_id: ID, outcome: "succeeded" });
    expect(calls).toEqual([
      ["token", id, undefined, { idempotencyKey: `mcp-token-${id}` }],
      [
        "report",
        id,
        { execution_token: TOKEN, outcome: "succeeded", cost: { state: "unknown" } },
        { idempotencyKey: `mcp-result-${id}` },
      ],
    ]);
    // the token never reaches the agent, in any written form
    expect(a).toEqual({ isError: false, texts: ['{"ok":true,"token":"[redacted]"}'] });
  });

  it("sends the reported cost items and the external id when given", async () => {
    const { tools, calls } = stub({ token: () => ({ execution_token: TOKEN }), report });
    const items = [{ provider_id: "p", provider_request_id: "r", amount_micros: "7" }];
    await tools.report_result({
      action_id: id,
      outcome: "failed",
      external_action_id: "ext-1",
      cost: { state: "reported", items },
    });
    await tools.report_result({ action_id: id, outcome: "unknown", cost: { state: "unknown" } });
    expect(calls[1]?.[2]).toEqual({
      execution_token: TOKEN,
      outcome: "failed",
      external_action_id: "ext-1",
      cost: { state: "reported", items },
    });
    expect(calls[3]?.[2]).toMatchObject({ cost: { state: "unknown" } });
  });

  it.each([[{}], [{ execution_token: "" }], [null], [{ execution_token: 1 }]])(
    "stops at the token step when the reply has no token (%j), without reporting",
    async (issued) => {
      const { tools, calls } = stub({ token: () => issued, report });
      const a = await tools.report_result({ action_id: id, outcome: "succeeded" });
      expect(calls.map((c) => c[0])).toEqual(["token"]);
      expect(JSON.parse(a.texts[0] ?? "")).toMatchObject({
        code: "unknown_error",
        outcome_unknown: true,
        idempotency_key: `mcp-token-${id}`,
        step: "token",
      });
      expect(a.texts[1]).toMatch(
        /^The outcome of the token step is unknown\. Repeat the same call/,
      );
    },
  );

  it("a refused token stops with the refusal and no note", async () => {
    const { tools, calls } = stub({
      token: () => {
        throw refusal("token_already_issued", {});
      },
    });
    const a = await tools.report_result({ action_id: id, outcome: "succeeded" });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(a.texts[0] ?? "")).toMatchObject({
      code: "token_already_issued",
      step: "token",
      outcome_unknown: false,
    });
    expect(a.texts).toHaveLength(1);
  });

  it("a report with an unknown outcome names its step, and holds no token", async () => {
    const { tools } = stub({
      token: () => ({ execution_token: TOKEN }),
      report: () => {
        throw new LevyrailNetworkError({
          timedOut: true,
          outcomeUnknown: true,
          attempts: 3,
          idempotencyKey: `x${TOKEN}`,
        });
      },
    });
    const a = await tools.report_result({ action_id: id, outcome: "succeeded" });
    expect(JSON.parse(a.texts[0] ?? "")).toMatchObject({
      step: "report",
      idempotency_key: "x[redacted]",
    });
    expect(a.texts[1]).toMatch(/^The outcome of the report step is unknown\./);
    expect(a.texts.join("")).not.toContain("lrx_token");
  });
});

describe("no text holds the key", () => {
  it("in any form an answer may write it", async () => {
    const pointer = KEY.replaceAll("~", "~0").replaceAll("/", "~1");
    const { tools } = stub({
      get: () => ({ a: KEY, b: encodeURIComponent(KEY), c: pointer }),
    });
    const a = await tools.get_action({ action_id: id });
    expect(a.texts.join("")).not.toContain(KEY);
    expect(a.texts[0]).toBe('{"a":"[redacted]","b":"[redacted]","c":"[redacted]"}');
  });

  it("redact leaves text without a secret, and an empty secret, alone", () => {
    expect(redact("nothing here", ["", "zzz"])).toBe("nothing here");
    // the JSON pointer token of a key holding `~` and `/`
    expect(redact("at /a~0b~1c/", "a~b/c")).toBe("at /[redacted]/");
    // the longest form first, so a form inside another is not left half-done
    expect(redact("abc", ["ab", "abc"])).toBe("[redacted]");
    expect(redact("a/b~c", "a/b~c")).toBe("[redacted]");
    expect(redact('"a\\"b"', 'a"b')).toBe('"[redacted]"');
  });
});

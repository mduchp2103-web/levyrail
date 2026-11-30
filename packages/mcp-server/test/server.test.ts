// LEV-016 (docs/integrations/mcp-server.md): the three tools, through a real MCP client over an
// in-memory transport and the real SDK over a fake `fetch`. What the agent can send is what the
// tool allows, what reaches the API is what the SDK sends, and what comes back is the API's answer.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@levyrail/sdk";
import { describe, expect, it } from "vitest";
import { createLevyrailServer, type ToolClient } from "../src/server.js";

const KEY = "lr_test_abcd1234_" + "A".repeat(43);
const ID = "01900000-0000-7000-8000-000000000000";

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}
type Reply = Response | Error;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
const problem = (status: number, code: string, retryable: boolean, extra: object = {}) =>
  json(
    {
      type: `https://levyrail.com/problems/${code}`,
      title: code,
      status,
      code,
      retryable,
      ...extra,
    },
    status,
    { "Content-Type": "application/problem+json" },
  );

/** An MCP client connected to the server, whose SDK answers from `replies` and records requests. */
async function connect(replies: Reply[], over: Partial<ToolClient> = {}) {
  const seen: Seen[] = [];
  const queue = [...replies];
  const sdk = createClient({
    apiKey: KEY,
    baseUrl: "https://api.example.test",
    fetch: ((url: string, init?: RequestInit) => {
      seen.push({
        url,
        method: init?.method ?? "GET",
        headers: init?.headers as Record<string, string>,
        body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      });
      const next = queue.shift();
      if (next === undefined) return Promise.reject(new Error("no reply left"));
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    }) as typeof fetch,
    sleep: () => Promise.resolve(),
    newIdempotencyKey: () => "key-1",
  });
  const server = createLevyrailServer({ ...sdk, ...over });
  const client = new Client({ name: "test-agent", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const block = (res.content as { type: string; text: string }[])[0];
    return { isError: res.isError === true, text: block?.text ?? "" };
  };
  return { client, call, seen };
}

const PROPOSE = {
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "Create order" },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: "2026-12-11T10:00:00Z",
};
const ANSWER = {
  action_id: ID,
  type: "http.request",
  execution_mode: "delegated",
  snapshot_schema: "levyrail.action.v1",
  snapshot_hash: "a".repeat(64),
  expires_at: "2026-12-11T10:00:00Z",
  policy: { version: null, decision: "REQUIRE_APPROVAL" },
};

describe("the tools an agent sees", () => {
  it("are three, named by the beta scope, and none can approve, cancel or execute", async () => {
    const { client } = await connect([]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "check_budget",
      "get_receipt",
      "propose_action",
    ]);
    for (const tool of tools) {
      expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(40);
      // no tool takes a tenant or a principal, and none takes a field it does not name
      const schema = tool.inputSchema as { additionalProperties?: unknown; properties?: object };
      expect(schema.additionalProperties, tool.name).toBe(false);
      for (const name of Object.keys(schema.properties ?? {}))
        expect(name, tool.name).not.toMatch(/org|client|agent|user|tenant|site|api_key/);
    }
  });

  it("say which are reads, and that none destroys anything", async () => {
    const { client } = await connect([]);
    const by = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t]));
    expect(by.check_budget?.annotations?.readOnlyHint).toBe(true);
    expect(by.get_receipt?.annotations?.readOnlyHint).toBe(true);
    expect(by.propose_action?.annotations?.readOnlyHint).toBe(false);
    for (const t of Object.values(by)) {
      expect(t.annotations?.destructiveHint, t.name).toBe(false);
      expect(t.annotations?.openWorldHint, t.name).toBe(false);
    }
    expect(by.propose_action?.description).toContain("Nothing is executed");
  });
});

describe("propose_action", () => {
  it("sends the proposal to POST /v1/actions with the key and an Idempotency-Key, and returns the answer", async () => {
    const { call, seen } = await connect([json(ANSWER, 201)]);
    const res = await call("propose_action", PROPOSE);
    expect(res.isError).toBe(false);
    expect(JSON.parse(res.text)).toEqual(ANSWER);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.url).toBe("https://api.example.test/v1/actions");
    expect(seen[0]?.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0]?.headers["Idempotency-Key"]).toBe('"key-1"');
    expect(seen[0]?.body).toEqual(PROPOSE);
  });

  it("takes the agent's own idempotency key out of the body and into the header", async () => {
    const { call, seen } = await connect([json(ANSWER, 201)]);
    await call("propose_action", { ...PROPOSE, idempotency_key: "agent-run-7" });
    expect(seen[0]?.headers["Idempotency-Key"]).toBe('"agent-run-7"');
    expect(seen[0]?.body).toEqual(PROPOSE);
  });

  it("refuses a field it does not have, above all a tenant or a principal, and sends nothing", async () => {
    for (const field of ["org_id", "client_id", "agent_id", "user_id", "api_key_id", "extra"]) {
      const { call, seen } = await connect([json(ANSWER, 201)]);
      const res = await call("propose_action", { ...PROPOSE, [field]: ID });
      expect(res.isError, field).toBe(true);
      expect(seen, field).toHaveLength(0);
    }
  });

  it("refuses money that is not a canonical string, and a currency that is not three capitals", async () => {
    const bad: unknown[] = [
      { amount_micros: 250000, currency: "USD" },
      { amount_micros: "0250000", currency: "USD" },
      { amount_micros: "-1", currency: "USD" },
      { amount_micros: "2.5", currency: "USD" },
      { amount_micros: "1e6", currency: "USD" },
      { amount_micros: "", currency: "USD" },
      { amount_micros: "1", currency: "usd" },
      { amount_micros: "1", currency: "USDT" },
      { amount_micros: "1" },
      { currency: "USD" },
      { amount_micros: "1", currency: "USD", org_id: ID },
      "250000",
      null,
    ];
    for (const estimate of bad) {
      const { call, seen } = await connect([json(ANSWER, 201)]);
      const res = await call("propose_action", { ...PROPOSE, estimate });
      expect(res.isError, JSON.stringify(estimate)).toBe(true);
      expect(seen, JSON.stringify(estimate)).toHaveLength(0);
    }
    const { call } = await connect([json(ANSWER, 201)]);
    expect(
      (
        await call("propose_action", {
          ...PROPOSE,
          estimate: { amount_micros: "0", currency: "EUR" },
        })
      ).isError,
    ).toBe(false);
  });

  it("refuses an idempotency key the API would refuse, rather than failing later", async () => {
    for (const idempotency_key of ["", "x".repeat(256), "tab\there", "é", 5]) {
      const { call, seen } = await connect([json(ANSWER, 201)]);
      const res = await call("propose_action", { ...PROPOSE, idempotency_key });
      expect(res.isError, JSON.stringify(idempotency_key)).toBe(true);
      // refused by the tool's own input check, which says why; not a crash further down
      expect(res.text, JSON.stringify(idempotency_key)).not.toContain("internal_error");
      expect(res.text, JSON.stringify(idempotency_key)).toContain("idempotency_key");
      expect(seen).toHaveLength(0);
    }
  });

  it("refuses a missing or mistyped member", async () => {
    for (const over of [
      { type: 1 },
      { payload: "x" },
      { payload: [] },
      { expires_at: 5 },
      { idempotency_key: 5 },
    ]) {
      const { call, seen } = await connect([json(ANSWER, 201)]);
      expect(
        (await call("propose_action", { ...PROPOSE, ...over })).isError,
        JSON.stringify(over),
      ).toBe(true);
      expect(seen).toHaveLength(0);
    }
    for (const missing of ["type", "payload", "estimate", "expires_at"]) {
      const args = Object.fromEntries(Object.entries(PROPOSE).filter(([k]) => k !== missing));
      const { call, seen } = await connect([json(ANSWER, 201)]);
      expect((await call("propose_action", args)).isError, missing).toBe(true);
      expect(seen).toHaveLength(0);
    }
  });

  it("resends after a network error with the same key, so the agent sees one proposal", async () => {
    const { call, seen } = await connect([new TypeError("fetch failed"), json(ANSWER, 201)]);
    const res = await call("propose_action", PROPOSE);
    expect(res.isError).toBe(false);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.headers["Idempotency-Key"]).toBe(seen[0]?.headers["Idempotency-Key"]);
  });
});

describe("check_budget", () => {
  const BUDGET = { budget_id: ID, currency: "USD", limit_micros: "10000000", blocked: false };

  it("reads GET /v1/budget, with the currency when given", async () => {
    const { call, seen } = await connect([json(BUDGET), json(BUDGET)]);
    expect(JSON.parse((await call("check_budget", { currency: "USD" })).text)).toEqual(BUDGET);
    await call("check_budget", {});
    expect(seen.map((s) => s.url)).toEqual([
      "https://api.example.test/v1/budget?currency=USD",
      "https://api.example.test/v1/budget",
    ]);
    expect(seen.map((s) => s.method)).toEqual(["GET", "GET"]);
    expect(seen[0]?.headers).not.toHaveProperty("Idempotency-Key");
  });

  it("refuses a currency that is not three capitals, and any other field", async () => {
    for (const args of [
      { currency: "usd" },
      { currency: "US" },
      { currency: 1 },
      { org_id: ID },
      { currency: "USD", client_id: ID },
    ]) {
      const { call, seen } = await connect([json(BUDGET)]);
      expect((await call("check_budget", args)).isError, JSON.stringify(args)).toBe(true);
      expect(seen).toHaveLength(0);
    }
  });
});

describe("get_receipt", () => {
  const RECEIPT = { receipt_id: `rcpt_${ID}`, action_id: ID };

  it("reads GET /v1/actions/{id}/receipt", async () => {
    const { call, seen } = await connect([json(RECEIPT)]);
    const res = await call("get_receipt", { action_id: ID });
    expect(JSON.parse(res.text)).toEqual(RECEIPT);
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.url).toBe(`https://api.example.test/v1/actions/${ID}/receipt`);
  });

  it("refuses what is not a UUID, so no path can be built from it", async () => {
    for (const action_id of ["", "1", "../x", `${ID}/cancel`, `${ID}?x=1`, `${ID} `, 5, null]) {
      const { call, seen } = await connect([json(RECEIPT)]);
      expect((await call("get_receipt", { action_id })).isError, JSON.stringify(action_id)).toBe(
        true,
      );
      expect(seen).toHaveLength(0);
    }
    const { call, seen } = await connect([json(RECEIPT)]);
    expect((await call("get_receipt", { action_id: ID, org_id: ID })).isError).toBe(true);
    expect((await call("get_receipt", {})).isError).toBe(true);
    expect(seen).toHaveLength(0);
  });
});

describe("a failure", () => {
  it("is the API's problem, its code first, and never carries the key", async () => {
    const { call } = await connect([
      problem(404, "not_found", false, {
        detail: "no such action",
        remediation: "check the id",
        errors: [{ path: "/action_id", message: "unknown" }],
      }),
    ]);
    const res = await call("get_receipt", { action_id: ID });
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.text)).toEqual({
      error: {
        code: "not_found",
        status: 404,
        retryable: false,
        title: "not_found",
        detail: "no such action",
        remediation: "check the id",
        errors: [{ path: "/action_id", message: "unknown" }],
      },
    });
    expect(res.text).not.toContain("lr_test_");
  });

  it("says how long to wait when the server asked", async () => {
    const limited = new Response(
      JSON.stringify({
        type: "t",
        title: "rate_limited",
        status: 429,
        code: "rate_limited",
        retryable: true,
      }),
      {
        status: 429,
        headers: { "Content-Type": "application/problem+json", "Retry-After": "3600" },
      },
    );
    const { call } = await connect([limited]);
    const res = await call("check_budget", {});
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.text)).toEqual({
      error: {
        code: "rate_limited",
        status: 429,
        retryable: true,
        title: "rate_limited",
        retry_after_seconds: 3600,
      },
    });
  });

  it("is a network error when no answer came: a read has nothing to settle, a proposal is an unknown outcome and gives its key", async () => {
    // Reversal of an expectation of this unmerged branch ("the outcome of a keyed call is not
    // unknown"): the independent review of the SDK showed it was wrong. Three attempts that got no
    // answer leave the outcome unknown whatever the key, and the agent needs the key to resend.
    const down = () => new TypeError("fetch failed");
    const { call, seen } = await connect([down(), down(), down(), down(), down(), down()]);
    const read = await call("get_receipt", { action_id: ID });
    expect(read.isError).toBe(true);
    expect(JSON.parse(read.text)).toEqual({
      error: { code: "network_error", outcome_unknown: false, timed_out: false },
    });
    const proposed = await call("propose_action", PROPOSE);
    expect(proposed.isError).toBe(true);
    const error = JSON.parse(proposed.text) as { error: Record<string, unknown> };
    expect(error).toEqual({
      error: {
        code: "network_error",
        outcome_unknown: true,
        timed_out: false,
        idempotency_key: expect.any(String) as string,
      },
    });
    // the key it gives is the key that was sent, on every attempt
    const sent = seen.slice(3).map((s) => s.headers["Idempotency-Key"]);
    expect(new Set(sent)).toEqual(new Set([`"${String(error.error.idempotency_key)}"`]));
    expect(seen).toHaveLength(6); // 1 + 2 retries, for each
  });

  it("resends a proposal with the key the error gave, and sends exactly that key", async () => {
    const down = () => new TypeError("fetch failed");
    const { call, seen } = await connect([down(), down(), down(), json({ action_id: ID })]);
    const first = JSON.parse((await call("propose_action", PROPOSE)).text) as {
      error: { idempotency_key: string };
    };
    await call("propose_action", { ...PROPOSE, idempotency_key: first.error.idempotency_key });
    expect(seen).toHaveLength(4);
    expect(seen[3]?.headers["Idempotency-Key"]).toBe(`"${first.error.idempotency_key}"`);
  });

  it("says a gateway error on a proposal is an unknown outcome too, with the key", async () => {
    const { LevyrailError } = await import("@levyrail/sdk");
    const { call } = await connect([], {
      actions: {
        propose: () =>
          Promise.reject(
            new LevyrailError({
              status: 504,
              code: "unknown",
              retryable: false,
              attempts: 3,
              outcomeUnknown: true,
              idempotencyKey: "k-1",
            }),
          ),
        receipt: () => Promise.reject(new Error("unused")),
      },
    });
    const res = await call("propose_action", PROPOSE);
    expect(JSON.parse(res.text)).toEqual({
      error: {
        code: "unknown",
        status: 504,
        retryable: false,
        outcome_unknown: true,
        idempotency_key: "k-1",
      },
    });
  });

  it("says the outcome is unknown when a call that changes state had no key", async () => {
    const { LevyrailNetworkError } = await import("@levyrail/sdk");
    const { call } = await connect([], {
      actions: {
        propose: () =>
          Promise.reject(
            new LevyrailNetworkError({ timedOut: true, outcomeUnknown: true, attempts: 1 }),
          ),
        receipt: () => Promise.reject(new Error("unused")),
      },
    });
    const res = await call("propose_action", PROPOSE);
    expect(JSON.parse(res.text)).toEqual({
      error: { code: "network_error", outcome_unknown: true, timed_out: true },
    });
  });

  it("is `internal_error` for anything else, with nothing of the message", async () => {
    const { call } = await connect([], {
      budget: { get: () => Promise.reject(new Error(`boom ${KEY}`)) },
    });
    const res = await call("check_budget", {});
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.text)).toEqual({ error: { code: "internal_error" } });
    expect(res.text).not.toContain("boom");
    expect(res.text).not.toContain("lr_test_");
    const thrown = await connect([], {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the point: a rejection that is not an Error
      budget: { get: () => Promise.reject("a string, not an Error") },
    });
    expect(JSON.parse((await thrown.call("check_budget", {})).text)).toEqual({
      error: { code: "internal_error" },
    });
  });
});

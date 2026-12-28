// The n8n node against the strict mock of the public API (tests/contract/mock), through a stand-in
// for n8n's execute context: docs/integrations/templates.md, "The n8n node" and test 5. Not n8n.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { NodeApiError, NodeOperationError, type INodeProperties } from "n8n-workflow";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@levyrail/sdk";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { Levyrail, LevyrailApi } from "../src/index.js";
import { failure } from "../src/nodes/Levyrail/call.js";
import { logs, runNode } from "./context.js";

const AGENT = mockKey("agent", 1);
const OTHER = mockKey("agent", 2);
const HUMAN = mockKey("human", 1);
const MISSING = "01900000-0000-7000-8000-000000000000";
const read = (p: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../${p}`, import.meta.url)), "utf8"));
interface Step {
  id: string;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: unknown;
}
const steps = (read("templates/sample-workflow.json") as { steps: Step[] }).steps;
const step = (id: string) => steps.find((s) => s.id === id) as Step;
const openapi = read("apps/api/openapi.json") as {
  paths: Record<string, Record<string, { parameters?: { name: string; in: string }[] }>>;
};

let mock: MockLevyrail;
let baseUrl: string;
/** Every output and every error text, for the key scan of test (d). */
const seen: string[] = [];

const run = async (items: Record<string, unknown>[], o: { key?: string; cof?: boolean } = {}) => {
  const out = await runNode({
    baseUrl,
    apiKey: o.key ?? AGENT,
    items,
    continueOnFail: o.cof ?? false,
  });
  seen.push(JSON.stringify(out));
  return out;
};
const fails = async (items: Record<string, unknown>[], key = AGENT, url?: string) => {
  try {
    await runNode({ baseUrl: url ?? baseUrl, apiKey: key, items });
  } catch (e) {
    const err = e as NodeApiError;
    seen.push(`${err.message} ${String(err.description)} ${JSON.stringify(err)} ${err.stack}`);
    return err;
  }
  throw new Error("the node did not fail");
};
const one = async (params: Record<string, unknown>, o?: { key?: string; cof?: boolean }) =>
  (await run([params], o))[0] as Record<string, unknown>;
const sent = (from: number) => mock.requests.slice(from);
const human = () => createClient({ apiKey: HUMAN, baseUrl });
const agentSdk = () => createClient({ apiKey: AGENT, baseUrl });

const expiresAt = () => new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d+Z$/, "Z");
const propose = (summary: string, extra: Record<string, unknown> = {}) => ({
  operation: "propose",
  actionType: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary },
  amountMicros: "250000",
  currency: "USD",
  expiresAt: expiresAt(),
  ...extra,
});
const result = (actionId: string, executionToken: string) => ({
  operation: "reportResult",
  actionId,
  executionToken,
  outcome: "succeeded",
  costState: "reported",
  costItems: {
    item: [{ providerId: "stripe", providerRequestId: "req_8Zk2", amountMicros: "8341" }],
  },
});

/** The file's body with its `{{name}}` filled in. */
const fill = (v: unknown, vars: Record<string, string>): unknown =>
  typeof v === "string"
    ? v.replace(/\{\{([a-z_]+)\}\}/g, (_, n: string) => vars[n] ?? `missing ${n}`)
    : Array.isArray(v)
      ? v.map((x) => fill(x, vars))
      : v !== null && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, vars)]))
        : v;

/** The request matches the file's step: method, path, which of the two headers, the body. */
function matchesStep(
  req: (typeof mock.requests)[number],
  id: string,
  vars: Record<string, string>,
) {
  const s = step(id);
  expect(req.method).toBe(s.method);
  expect(req.path).toBe((s.path ?? "").replace("{id}", vars.action_id ?? ""));
  const want = Object.keys(s.headers ?? {}).map((h) => h.toLowerCase());
  for (const h of ["idempotency-key", "content-type"])
    expect(req.headers[h] !== undefined, `${id}: ${h}`).toBe(want.includes(h));
  expect(req.headers.authorization).toBe(`Bearer ${AGENT}`);
  if (want.includes("idempotency-key")) expect(req.headers["idempotency-key"]).toMatch(/^".+"$/);
  expect(req.body).toEqual(s.body === undefined ? undefined : fill(s.body, vars));
}

/** Propose, approve as a person (a human key, not the node), and return the action id. */
async function approved(summary: string) {
  const reply = await one(propose(summary));
  const id = reply.action_id as string;
  await human().actions.decide(id, {
    decision: "approve",
    snapshot_hash: reply.snapshot_hash as string,
  });
  return id;
}

beforeAll(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation((...a) => logs.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a) => logs.push(a.join(" ")));
  vi.spyOn(console, "warn").mockImplementation((...a) => logs.push(a.join(" ")));
});

describe("(e) the description", () => {
  const node = new Levyrail();
  const operation = node.description.properties.find((p) => p.name === "operation");
  /** Every field, with the fields inside a collection and the groups of a fixed collection. */
  const fields = (props: readonly INodeProperties[]): { name: string; type: string }[] =>
    props.flatMap((p) => [
      p,
      ...(p.type === "collection" ? fields((p.options ?? []) as INodeProperties[]) : []),
      ...(p.type === "fixedCollection"
        ? (p.options ?? []).flatMap((g) => [
            { name: g.name, type: "group" },
            ...fields((g as { values?: INodeProperties[] }).values ?? []),
          ])
        : []),
    ]);
  const names = (props: readonly INodeProperties[]) => fields(props).map((f) => f.name);

  it("has exactly the eleven operations, none of them a decision or the kill switch", () => {
    const values = (operation?.options ?? []).map((o) => (o as { value: string }).value);
    expect(values.sort()).toEqual([
      "get",
      "getBudget",
      "getConfirmations",
      "getEvidencePack",
      "getReceipt",
      "getVerification",
      "issueExecutionToken",
      "list",
      "propose",
      "reportResult",
      "verify",
    ]);
    expect(JSON.stringify(operation)).not.toMatch(/approv|deny|decide|kill/i);
  });

  it("has no field named like a tenant, and the credential holds the key as a password", () => {
    const all = [...names(node.description.properties), ...names(new LevyrailApi().properties)];
    expect(all.filter((n) => /org|client|agent|tenant/i.test(n))).toEqual([]);
    expect(node.description.credentials).toEqual([
      { name: "levyrailApi", required: true, testedBy: "levyrailApiTest" },
    ]);
    const key = new LevyrailApi().properties.find((p) => p.name === "apiKey");
    expect(key?.typeOptions?.password).toBe(true);
  });

  it("keeps every amount a string field", () => {
    const amounts = fields(node.description.properties).filter((f) => /amount/i.test(f.name));
    expect(amounts.map((f) => f.type)).toEqual(["string", "string"]);
  });
});

describe("(a) each operation sends the request of the sample workflow and the OpenAPI document", () => {
  it("runs the six calls of the file, each as the file lists it, and returns the API's reply", async () => {
    const expires = expiresAt();
    let from = mock.requests.length;
    const proposed = await one({ ...propose("Create order 1234 for ACME"), expiresAt: expires });
    const vars: Record<string, string> = {
      target_method: "POST",
      target_url: "https://api.example.com/v1/orders",
      summary: "Create order 1234 for ACME",
      amount_micros: "250000",
      currency: "USD",
      expires_at: expires,
      action_id: proposed.action_id as string,
    };
    expect(sent(from)).toHaveLength(1);
    matchesStep(sent(from)[0] as never, "propose", vars);
    expect(proposed.policy).toMatchObject({ decision: "REQUIRE_APPROVAL" });

    from = mock.requests.length;
    const status = await one({ operation: "get", actionId: vars.action_id });
    matchesStep(sent(from)[0] as never, "wait_for_approval", vars);
    expect(status).toEqual(await agentSdk().actions.get(vars.action_id as string));

    await human().actions.decide(vars.action_id as string, {
      decision: "approve",
      snapshot_hash: proposed.snapshot_hash as string,
    });

    from = mock.requests.length;
    const token = await one({ operation: "issueExecutionToken", actionId: vars.action_id });
    matchesStep(sent(from)[0] as never, "execution_token", vars);
    vars.execution_token = token.execution_token as string;

    from = mock.requests.length;
    const reported = await one(result(vars.action_id as string, vars.execution_token));
    matchesStep(sent(from)[0] as never, "report_result", {
      ...vars,
      outcome: "succeeded",
      provider_id: "stripe",
      provider_request_id: "req_8Zk2",
      cost_amount_micros: "8341",
    });
    expect(reported.execution_status).toBe("SUCCEEDED");

    from = mock.requests.length;
    const receipt = await one({ operation: "getReceipt", actionId: vars.action_id });
    matchesStep(sent(from)[0] as never, "receipt", vars);
    expect(receipt).toEqual(await agentSdk().actions.receipt(vars.action_id as string));
    expect(JSON.stringify(receipt)).toContain('"amount_micros":"8341"');
  });

  it("sends the optional fields of the token and the result only when set", async () => {
    const id = await approved("optional fields");
    let from = mock.requests.length;
    const token = await one({ operation: "issueExecutionToken", actionId: id, ttlSeconds: 120 });
    expect(sent(from)[0]?.body).toEqual({ ttl_seconds: 120 });
    expect(sent(from)[0]?.headers["content-type"]).toBe("application/json");
    from = mock.requests.length;
    await one({
      operation: "reportResult",
      actionId: id,
      executionToken: token.execution_token,
      outcome: "unknown",
      externalActionId: "ord_1234",
      costState: "unknown",
    });
    expect(sent(from)[0]?.body).toEqual({
      execution_token: token.execution_token,
      outcome: "unknown",
      external_action_id: "ord_1234",
      cost: { state: "unknown" },
    });
  });

  it("lists actions and reads the budget with the query of the OpenAPI operation", async () => {
    let from = mock.requests.length;
    const page = await one({
      operation: "list",
      filters: { authorizationStatus: "PENDING", executionMode: "delegated", limit: 10 },
    });
    const listed = new URL(sent(from)[0]?.path ?? "", "http://x");
    expect(sent(from)[0]?.method).toBe("GET");
    expect(listed.pathname).toBe("/v1/actions");
    const declared = (openapi.paths["/v1/actions"]?.get?.parameters ?? []).map((p) => p.name);
    expect([...listed.searchParams.keys()].every((k) => declared.includes(k))).toBe(true);
    expect(Object.fromEntries(listed.searchParams)).toEqual({
      authorization_status: "PENDING",
      execution_mode: "delegated",
      limit: "10",
    });
    expect(page).toEqual(
      await agentSdk().actions.list({
        authorization_status: "PENDING",
        execution_mode: "delegated",
        limit: 10,
      }),
    );

    from = mock.requests.length;
    const budget = await one({ operation: "getBudget", budgetCurrency: "USD" });
    expect(sent(from).map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v1/budget?currency=USD"]);
    expect(openapi.paths["/v1/budget"]?.get?.parameters?.map((p) => p.name)).toEqual(["currency"]);
    expect(budget).toEqual(await agentSdk().budget.get({ currency: "USD" }));
    for (const r of sent(from - 1)) expect(r.headers["idempotency-key"]).toBeUndefined();

    from = mock.requests.length;
    await one({ operation: "getBudget" });
    await one({ operation: "list" });
    expect(sent(from).map((r) => r.path)).toEqual(["/v1/budget", "/v1/actions"]);
  });

  it("a filter named like a member of every object is no filter: nothing of it is sent", async () => {
    const from = mock.requests.length;
    const filters = JSON.parse(
      '{"constructor":"a","__proto__":"b","toString":"c","hasOwnProperty":"d","limit":10}',
    ) as Record<string, string>;
    await one({ operation: "list", filters });
    expect(sent(from).map((r) => r.path)).toEqual(["/v1/actions?limit=10"]);
  });

  it("accepts the payload as JSON text, and refuses one that is not an object", async () => {
    const reply = await one(
      propose("as text", { payload: '{"method":"GET","url":"https://a.example","summary":"t"}' }),
    );
    expect(reply.action_id).toEqual(expect.any(String));
    const from = mock.requests.length;
    const err = await fails([propose("bad", { payload: "[1,2]" })]);
    expect(err).toBeInstanceOf(NodeOperationError);
    expect(err.message).toContain("payload");
    expect(sent(from)).toHaveLength(0);
  });
});

describe("(b) a keyed call is resent with the same key and body", () => {
  const state = { id: "", token: "" };
  it("drop_after on each of the three keyed calls: one resend, the same key, one action", async () => {
    const before = mock.actions.size;
    for (const [route, params] of [
      [/^POST \/v1\/actions$/, () => propose("dropped once")],
      [/execution-token$/, () => ({ operation: "issueExecutionToken", actionId: state.id })],
      [/result$/, () => result(state.id, state.token)],
    ] as const) {
      const from = mock.requests.length;
      mock.inject({ match: route, fault: "drop_after" });
      const reply = await one(params());
      const reqs = sent(from);
      expect(reqs).toHaveLength(2);
      expect(reqs[1]?.headers["idempotency-key"]).toBe(reqs[0]?.headers["idempotency-key"]);
      expect(reqs[1]?.body).toEqual(reqs[0]?.body);
      if (reply.snapshot_hash !== undefined) {
        state.id = reply.action_id as string;
        await human().actions.decide(state.id, {
          decision: "approve",
          snapshot_hash: reply.snapshot_hash as string,
        });
      }
      if (reply.execution_token !== undefined) state.token = reply.execution_token as string;
    }
    expect(mock.actions.size - before).toBe(1);
    expect(mock.actions.get(state.id)?.execution).toBe("SUCCEEDED");
  });

  it("a key given by the user is sent as it is, and a re-run with it finds the same action", async () => {
    const before = mock.actions.size;
    const from = mock.requests.length;
    const params = propose("re-run", { idempotencyKey: "wf-42-propose" });
    const first = await one(params);
    const again = await one(params);
    expect(again.action_id).toBe(first.action_id);
    expect(sent(from).map((r) => r.headers["idempotency-key"])).toEqual([
      '"wf-42-propose"',
      '"wf-42-propose"',
    ]);
    expect(mock.actions.size - before).toBe(1);
  });

  it("without a key, each item gets its own: two items with the same body are two actions", async () => {
    const before = mock.actions.size;
    const from = mock.requests.length;
    const params = propose("two items");
    const out = await run([params, params]);
    const keys = sent(from).map((r) => r.headers["idempotency-key"]);
    expect(new Set(keys).size).toBe(2);
    expect(out[0]?.action_id).not.toBe(out[1]?.action_id);
    expect(mock.actions.size - before).toBe(2);
  });
});

describe("(c) what is resent and what is not", () => {
  it("every operation that changes state carries an Idempotency-Key: none is unkeyed", () => {
    const posts = steps.filter((s) => s.method === "POST" && s.id !== "approve");
    expect(posts.map((s) => s.id)).toEqual(["propose", "execution_token", "report_result"]);
    for (const s of posts) expect(Object.keys(s.headers ?? {})).toContain("Idempotency-Key");
  });

  it("a 503 on a keyed call is resent with the same key; on a read, the read is resent", async () => {
    const before = mock.actions.size;
    let from = mock.requests.length;
    mock.inject({ match: /^POST \/v1\/actions$/, fault: "503" });
    const reply = await one(propose("after a 503"));
    expect(sent(from)).toHaveLength(2);
    expect(sent(from)[1]?.headers["idempotency-key"]).toBe(
      sent(from)[0]?.headers["idempotency-key"],
    );
    expect(mock.actions.size - before).toBe(1);

    from = mock.requests.length;
    mock.inject({ match: /^GET \/v1\/actions\//, fault: "503" });
    await one({ operation: "get", actionId: reply.action_id });
    expect(sent(from).map((r) => r.method)).toEqual(["GET", "GET"]);
  });

  it("a keyed call never answered: an error with outcome_unknown and the key, never a new key", async () => {
    const before = mock.actions.size;
    const from = mock.requests.length;
    mock.inject({ match: /^POST \/v1\/actions$/, fault: "drop", times: 3 });
    const out = await one(propose("never answered"), { cof: true });
    const keys = sent(from).map((r) => r.headers["idempotency-key"]);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(out).toEqual({
      error: {
        code: "network_error",
        status: null,
        retryable: true,
        outcome_unknown: true,
        attempts: 3,
        idempotency_key: (keys[0] ?? "").slice(1, -1),
      },
    });
    expect(mock.actions.size - before).toBe(0);

    mock.inject({ match: /^POST \/v1\/actions$/, fault: "drop", times: 3 });
    const err = await fails([propose("never answered, thrown")]);
    expect(err).toBeInstanceOf(NodeOperationError);
    expect(err.message).toContain("network_error");
    expect(err.message).toContain("outcome_unknown: true");
  });

  it("a refusal of the API is an error with its code; outcome_unknown is false", async () => {
    const out = await one({ operation: "get", actionId: MISSING }, { cof: true });
    expect(out).toEqual({
      error: {
        code: "not_found",
        status: 404,
        retryable: false,
        outcome_unknown: false,
        attempts: 1,
        idempotency_key: null,
        title: "Not found",
        detail: "The resource does not exist or is not visible to this key.",
      },
    });
    const err = await fails([{ operation: "getReceipt", actionId: MISSING }]);
    expect(err).toBeInstanceOf(NodeApiError);
    expect(err.message).toContain("not_found");
    expect(err.message).toContain("outcome_unknown: false");
    const bad = await one(propose("x", { amountMicros: "01" }), { cof: true });
    expect(bad.error).toMatchObject({
      code: "validation_failed",
      errors: expect.any(Array) as unknown,
    });
  });

  it("an amount that is a number is refused before anything is sent", async () => {
    const from = mock.requests.length;
    const err = await fails([propose("number", { amountMicros: 250000 })]);
    expect(err).toBeInstanceOf(NodeOperationError);
    expect(err.message).toContain("amountMicros");
    const id = await approved("cost as a number");
    const out = await one(
      {
        ...result(id, "tok"),
        costItems: { item: [{ providerId: "p", providerRequestId: "r", amountMicros: 8341 }] },
      },
      { cof: true },
    );
    expect(out.error).toMatchObject({ code: "invalid_parameter", attempts: 0 });
    expect(sent(from).filter((r) => r.path.endsWith("/result"))).toHaveLength(0);
  });
});

describe("(d) the API key is in no error, no output and no log", () => {
  it("an answer that carries the key gives it back redacted", async () => {
    const id = await approved(`summary with ${AGENT} inside`);
    const receipt = await one({ operation: "getReceipt", actionId: id });
    expect(JSON.stringify(receipt)).toContain("[redacted]");
  });

  it("another agent's action, a key the API refuses, credentials that are not valid", async () => {
    const id = await approved("someone else's");
    expect(
      await one({ operation: "getReceipt", actionId: id }, { key: OTHER, cof: true }),
    ).toMatchObject({
      error: { code: "not_found" },
    });
    const refused = `lr_test_agent999_${"z".repeat(43)}`;
    const err = await fails([{ operation: "getBudget" }], `lr_test_nobody_${"q".repeat(40)}`);
    expect(err.message).toContain("unauthorized");
    for (const [key, url] of [
      ["lr_test_has space", baseUrl],
      ["sk_live_abcdef", baseUrl],
      [refused, "http://example.com"],
      [refused, "https://user:s3cr3tpw@api.example.com"],
      [refused, "not a url"],
    ] as const) {
      const e = await fails([{ operation: "getBudget" }], key, url);
      expect(e).toBeInstanceOf(NodeOperationError);
      expect(`${e.message} ${String(e.description)}`).not.toContain(key);
      expect(`${e.message} ${String(e.description)}`).not.toContain("s3cr3tpw");
    }
  });

  it("no output, error or log line seen in this file holds a key", () => {
    expect(seen.length).toBeGreaterThan(20);
    const keys = [AGENT, OTHER, "s3cr3tpw", "lr_test_has space", "sk_live_abcdef", "nobody_qqq"];
    for (const key of keys) for (const text of [...seen, ...logs]) expect(text).not.toContain(key);
  });
});

describe("(f) review of the node by an independent reader", () => {
  const items = (n: number, summary: string) => Array.from({ length: n }, () => propose(summary));

  it("Retry On Fail runs the node again in the same execution: the same keys, so no second action", async () => {
    const before = mock.actions.size;
    const from = mock.requests.length;
    const args = { baseUrl, apiKey: AGENT, items: items(3, "retried"), executionId: "exec-retry" };
    const first = await runNode(args);
    const again = await runNode(args); // what n8n does after an error, items already done included
    expect(again).toEqual(first);
    expect(mock.actions.size - before).toBe(3);
    const keys = sent(from).flatMap((r) => r.headers["idempotency-key"] ?? []);
    expect(new Set(keys).size).toBe(3); // one per item, the same on the second run
    const other = await runNode({ ...args, executionId: "exec-other" });
    expect(mock.actions.size - before).toBe(6); // a new execution is a new proposal
    expect(other).toHaveLength(3);
  });

  it("a loop runs the node again with the next run index: the same request is a new proposal", async () => {
    const before = mock.actions.size;
    const same = { baseUrl, apiKey: AGENT, items: [propose("looped")], executionId: "exec-loop" };
    await runNode({ ...same, runIndex: 0 });
    await runNode({ ...same, runIndex: 0 }); // Retry On Fail: the same run
    expect(mock.actions.size - before).toBe(1);
    await runNode({ ...same, runIndex: 1 }); // the next turn of the loop
    expect(mock.actions.size - before).toBe(2);
  });

  it("Retry On Fail re-evaluates expiresAt (an expression like now + 1 day): the same key, one action", async () => {
    const before = mock.actions.size;
    const from = mock.requests.length;
    const same = { baseUrl, apiKey: AGENT, executionId: "exec-expiry" };
    const first = await runNode({
      ...same,
      items: [propose("expiry", { expiresAt: expiresAt() })],
    });
    const later = new Date(Date.now() + 2 * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z");
    const again = await runNode({ ...same, items: [propose("expiry", { expiresAt: later })] });
    const keys = sent(from).flatMap((r) => r.headers["idempotency-key"] ?? []);
    expect(new Set(keys).size).toBe(1); // spec 4.1: expires_at is not in the fingerprint
    expect(mock.actions.size - before).toBe(1);
    expect(again).toEqual(first); // the stored reply, the original expiry
  });

  it("Retry On Fail with another ttlSeconds: the same key, so the same token (spec 4.2)", async () => {
    const id = await approved("ttl");
    const from = mock.requests.length;
    const same = { baseUrl, apiKey: AGENT, executionId: "exec-ttl" };
    await runNode({
      ...same,
      items: [{ operation: "issueExecutionToken", actionId: id, ttlSeconds: 120 }],
    });
    await runNode({
      ...same,
      items: [{ operation: "issueExecutionToken", actionId: id, ttlSeconds: 90 }],
    });
    const keys = sent(from).flatMap((r) => r.headers["idempotency-key"] ?? []);
    expect(new Set(keys).size).toBe(1);
  });

  it("a different body in the same execution is a different key, not a replay of the old one", async () => {
    const from = mock.requests.length;
    const same = { baseUrl, apiKey: AGENT, executionId: "exec-body" };
    await runNode({ ...same, items: [propose("one")] });
    await runNode({ ...same, items: [propose("two")] });
    const keys = sent(from).flatMap((r) => r.headers["idempotency-key"] ?? []);
    expect(new Set(keys).size).toBe(2);
  });

  it("nothing of an input item reaches the request body (the tenant is the key's)", async () => {
    const from = mock.requests.length;
    await runNode({
      baseUrl,
      apiKey: AGENT,
      items: [propose("with input")],
      inputs: [{ org_id: "o1", client_id: "c1", agent_id: "a1", amount_micros: "9" }],
    });
    const [req] = sent(from).filter((r) => r.path === "/v1/actions" && r.method === "POST");
    expect(Object.keys(req?.body as object).sort()).toEqual([
      "estimate",
      "expires_at",
      "payload",
      "type",
    ]);
  });

  it("an id that is not a UUID is refused here as a parameter, before anything is sent", async () => {
    const from = mock.requests.length;
    const out = await one({ operation: "get", actionId: "not-a-uuid" }, { cof: true });
    expect(out).toMatchObject({ error: { code: "invalid_parameter", attempts: 0 } });
    expect(sent(from)).toHaveLength(0);
    const bad = await one(propose("bad key", { idempotencyKey: "has\nnewline" }), { cof: true });
    expect(bad).toMatchObject({ error: { code: "invalid_parameter", outcome_unknown: false } });
    expect(sent(from)).toHaveLength(0);
  });

  it("a payload that cannot be written as JSON is refused here, not called an unknown outcome", async () => {
    const from = mock.requests.length;
    const deep = "[".repeat(50_000) + "]".repeat(50_000);
    for (const n of ["1e400", deep]) {
      const payload = `{"method":"GET","url":"https://a.example","summary":"t","n":${n}}`;
      expect(await one(propose("x", { payload }), { cof: true })).toMatchObject({
        error: { code: "invalid_parameter", attempts: 0, outcome_unknown: false },
      });
    }
    expect(sent(from)).toHaveLength(0);
  });

  it("an error that is not the API's: a keyed call may have been done, a read has nothing to settle", () => {
    expect(failure(new Error("boom"), "k1")).toMatchObject({
      code: "unknown_error",
      outcome_unknown: true,
      idempotency_key: "k1",
      message: "boom",
    });
    expect(failure(new Error("boom"), null)).toMatchObject({ outcome_unknown: false });
  });

  it("bad credentials say which part, and nothing is sent", async () => {
    const from = mock.requests.length;
    const k = await fails([{ operation: "getBudget" }], "sk_live_abcdef");
    expect(k.message).toContain("API key");
    const u = await fails([{ operation: "getBudget" }], AGENT, "http://example.com");
    expect(u.message).toContain("base URL");
    expect(sent(from)).toHaveLength(0);
  });

  it("the thrown error of an unknown outcome names the key to run again with", async () => {
    mock.inject({ match: /^POST \/v1\/actions$/, fault: "drop", times: 3 });
    const err = await fails([propose("unknown, thrown", { idempotencyKey: "my-stable-key-1" })]);
    expect(String(err.description)).toContain("with the idempotency key my-stable-key-1");
    expect(String(err.description)).toContain("never with a new key");
  });
});

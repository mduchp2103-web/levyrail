// The sample workflow of docs/integrations/quickstart.md, through the SDK over real HTTP, against
// the mock API of tests/contract/mock (which is held to the OpenAPI document by its own tests):
// propose, get approved by a person, ask for the token, report, read. And the retry rule of
// docs/api-spec-v1.md §1.8 with faults the server really makes: a 503, a 429, a dropped
// connection, a slow answer.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MockLevyrail } from "../../../tests/contract/mock/server.js";
import { LevyrailError, LevyrailNetworkError, createClient } from "../src/index.js";

const AGENT_KEY = "lr_test_agent_aaaaaaaaaaaa";
const HUMAN_KEY = "lr_test_human_cccccccccccc";

let mock: MockLevyrail;
let url: string;
const slept: number[] = [];
const agent = (
  over: Parameters<typeof createClient>[0] extends infer O ? Partial<O> : never = {},
) =>
  createClient({
    apiKey: AGENT_KEY,
    baseUrl: url,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
    ...over,
  });
const human = () => createClient({ apiKey: HUMAN_KEY, baseUrl: url });

const proposal = (summary: string) => ({
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
});

beforeAll(async () => {
  mock = new MockLevyrail();
  url = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});
beforeEach(() => {
  slept.length = 0;
  mock.requests.length = 0;
});

describe("the sample workflow", () => {
  it("proposes, is approved by a person, gets the token, reports and reads", async () => {
    const client = agent();
    const proposed = await client.actions.propose(proposal("order 1"));
    expect(proposed.policy.decision).toBe("REQUIRE_APPROVAL");

    expect((await client.actions.get(proposed.action_id)).status.authorization).toBe("PENDING");
    // an agent cannot approve: the API refuses the key, and the SDK says why by code
    const refused = await client.actions
      .decide(proposed.action_id, { decision: "approve", snapshot_hash: proposed.snapshot_hash })
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(LevyrailError);
    expect((refused as LevyrailError).code).toBe("wrong_principal_kind");

    await human().actions.decide(proposed.action_id, {
      decision: "approve",
      snapshot_hash: proposed.snapshot_hash,
    });
    const token = await client.actions.issueExecutionToken(proposed.action_id);
    const result = await client.actions.reportResult(proposed.action_id, {
      execution_token: token.execution_token,
      outcome: "succeeded",
      cost: {
        state: "reported",
        items: [{ provider_id: "stripe", provider_request_id: "req_e2e_1", amount_micros: "8341" }],
      },
    });
    expect(result.evidence_level).toBe("self_reported");

    const after = await client.actions.get(proposed.action_id);
    expect(after.status).toEqual({
      authorization: "AUTHORIZED",
      execution: "SUCCEEDED",
      verification: "NOT_CHECKED",
    });
    // (the read of an action is typed as the managed demo's shape until issue #351 flips the document)
    expect((after as { evidence_level?: unknown }).evidence_level).toBe("self_reported"); // never `verified`: nothing checked it
    expect((await client.budget.get({ currency: "USD" })).spent_micros).toBe("8341");
    expect((await client.usage.get()).plan).toBe("free");
  });

  it("lists every action page after page", async () => {
    const client = agent();
    for (const n of ["a", "b", "c"]) await client.actions.propose(proposal(`list ${n}`));
    const ids: string[] = [];
    for await (const a of client.actions.listAll({ limit: 2 })) ids.push(a.action_id);
    expect(ids.length).toBeGreaterThanOrEqual(3);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("sends the same Idempotency-Key and gets the first answer back", async () => {
    const client = agent();
    const body = proposal("replay");
    const a = await client.actions.propose(body, { idempotencyKey: "e2e-replay-1" });
    const b = await client.actions.propose(body, { idempotencyKey: "e2e-replay-1" });
    expect(b).toEqual(a);
    const other = await client.actions
      .propose(proposal("another"), { idempotencyKey: "e2e-replay-1" })
      .catch((e: unknown) => e);
    expect((other as LevyrailError).code).toBe("idempotency_key_mismatch");
    // the key went out as an RFC 9651 string
    const sent = mock.requests
      .filter((r) => r.method === "POST")
      .map((r) => r.headers["idempotency-key"]);
    expect(sent).toEqual(['"e2e-replay-1"', '"e2e-replay-1"', '"e2e-replay-1"']);
  });

  it("replays a proposal whose key has a quote and a backslash in it", async () => {
    const client = agent();
    const body = proposal("odd key");
    const key = 'run "7" a\\b';
    const a = await client.actions.propose(body, { idempotencyKey: key });
    const b = await client.actions.propose(body, { idempotencyKey: key });
    expect(b).toEqual(a);
  });

  it("surfaces a problem with its code and what to fix", async () => {
    const bad = { ...proposal("bad"), estimate: { amount_micros: "250000", currency: "usd" } };
    const e = (await agent()
      .actions.propose(bad)
      .catch((x: unknown) => x)) as LevyrailError;
    expect([e.code, e.status, e.retryable]).toEqual(["validation_failed", 400, false]);
    expect(e.errors?.length).toBeGreaterThan(0);
  });
});

describe("the retry rule against a server that really fails", () => {
  it("resends a proposal after a 503 with the same key, and one action is made", async () => {
    const before = mock.actions.size;
    mock.inject({ match: /POST \/v1\/actions$/, fault: "503" });
    const a = await agent().actions.propose(proposal("after 503"));
    expect(mock.actions.size).toBe(before + 1);
    const posts = mock.requests.filter((r) => r.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[1]?.headers["idempotency-key"]).toBe(posts[0]?.headers["idempotency-key"]);
    expect(slept).toHaveLength(1); // one back-off
    expect(a.action_id).toBeDefined();
  });

  it("waits what Retry-After says after a 429, then reads", async () => {
    mock.inject({ match: /GET \/v1\/usage/, fault: "429" });
    expect((await agent().usage.get()).plan).toBe("free");
    expect(slept).toEqual([1000]);
  });

  it("resends a read after a dropped connection", async () => {
    mock.inject({ match: /GET \/v1\/usage/, fault: "drop" });
    expect((await agent().usage.get()).plan).toBe("free");
    expect(mock.requests.filter((r) => r.path === "/v1/usage")).toHaveLength(2);
  });

  it("never resends a cancel that got no answer, and says the outcome is unknown", async () => {
    const client = agent();
    const a = await client.actions.propose(proposal("to cancel"));
    mock.requests.length = 0;
    mock.inject({ match: /POST \/v1\/actions\/[^/]+\/cancel/, fault: "drop" });
    const e = (await client.actions
      .cancel(a.action_id)
      .catch((x: unknown) => x)) as LevyrailNetworkError;
    expect(e).toBeInstanceOf(LevyrailNetworkError);
    expect([e.outcomeUnknown, e.attempts]).toEqual([true, 1]);
    expect(mock.requests.filter((r) => r.path.endsWith("/cancel"))).toHaveLength(1);
    // the way out is to read, not to repeat
    expect((await client.actions.get(a.action_id)).status.authorization).toBe("PENDING");
  });

  it("resends a proposal whose answer was lost after the work was done, with the same key: one action", async () => {
    // The server commits, then the connection dies: the client cannot tell. The key makes the
    // resend safe, and the server answers it with the action it already made (hard rule 5).
    const before = mock.actions.size;
    mock.inject({ match: /POST \/v1\/actions$/, fault: "drop_after" });
    const a = await agent().actions.propose(proposal("answer lost"));
    expect(mock.actions.size).toBe(before + 1);
    const posts = mock.requests.filter((r) => r.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[1]?.headers["idempotency-key"]).toBe(posts[0]?.headers["idempotency-key"]);
    expect([...mock.actions.keys()]).toContain(a.action_id);
  });

  it("hands back the key when a proposal never gets an answer, and the key replays the action", async () => {
    const before = mock.actions.size;
    mock.inject({ match: /POST \/v1\/actions$/, fault: "drop_after", times: 2 });
    const client = agent({ maxRetries: 1 });
    const body = proposal("never answered"); // the same body again: that is what a resend is
    const e = (await client.actions.propose(body).catch((x: unknown) => x)) as LevyrailNetworkError;
    expect(e).toBeInstanceOf(LevyrailNetworkError);
    expect([e.outcomeUnknown, e.attempts]).toEqual([true, 2]);
    expect(e.idempotencyKey).toBeDefined();
    expect(mock.actions.size).toBe(before + 1); // done, and nobody was told
    // Resending with the key the error carries gives the action that exists, not a second one.
    const same = await client.actions.propose(body, {
      idempotencyKey: e.idempotencyKey as string,
    });
    expect(mock.actions.size).toBe(before + 1);
    expect([...mock.actions.keys()]).toContain(same.action_id);
  });

  it("does not resend a cancel whose answer was lost after it was done: reading shows it", async () => {
    const client = agent();
    const a = await client.actions.propose(proposal("cancelled, answer lost"));
    mock.requests.length = 0;
    mock.inject({ match: /POST \/v1\/actions\/[^/]+\/cancel/, fault: "drop_after" });
    const e = (await client.actions
      .cancel(a.action_id)
      .catch((x: unknown) => x)) as LevyrailNetworkError;
    expect([e.outcomeUnknown, e.attempts, e.idempotencyKey]).toEqual([true, 1, undefined]);
    expect(mock.requests.filter((r) => r.path.endsWith("/cancel"))).toHaveLength(1);
    expect((await client.actions.get(a.action_id)).status.authorization).toBe("CANCELLED");
  });

  it("times out a slow answer and reports it as a timeout", async () => {
    mock.inject({ match: /GET \/v1\/usage/, fault: "slow", times: 2 });
    const e = (await agent({ timeoutMs: 100, maxRetries: 1 })
      .usage.get()
      .catch((x: unknown) => x)) as LevyrailNetworkError;
    expect(e).toBeInstanceOf(LevyrailNetworkError);
    expect([e.timedOut, e.attempts]).toEqual([true, 2]);
  });
});

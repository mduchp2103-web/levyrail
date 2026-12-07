// The SDK against the strict mock of the public API (tests/contract/mock): the sample workflow end
// to end over real HTTP, and the retry rule (spec §1.8) against faults it injects.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { LevyrailError, LevyrailNetworkError, createClient } from "../src/index.js";

const execFileAsync = promisify(execFile);
const AGENT = mockKey("agent", 1);
const OTHER_AGENT = mockKey("agent", 2);
const HUMAN = mockKey("human", 1);

let mock: MockLevyrail;
let baseUrl: string;
const slept: number[] = [];
const client = (apiKey: string) =>
  createClient({
    apiKey,
    baseUrl,
    maxWaitMs: 5_000,
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve();
    },
  });
const proposal = (summary: string, micros = "250000") => ({
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary },
  estimate: { amount_micros: micros, currency: "USD" },
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
});

beforeAll(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

describe("the sample workflow", () => {
  it("proposes, is approved by a person, takes the token, reports, and reads the receipt", async () => {
    const agent = client(AGENT);
    const human = client(HUMAN);
    const p = await agent.actions.propose(proposal("e2e order"));
    expect(p.policy.decision).toBe("REQUIRE_APPROVAL");
    // an agent key cannot approve
    const refused = await agent.actions
      .decide(p.action_id, { decision: "approve", snapshot_hash: p.snapshot_hash })
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(LevyrailError);
    expect((refused as LevyrailError).code).toBe("forbidden_scope");
    await human.actions.decide(p.action_id, {
      decision: "approve",
      snapshot_hash: p.snapshot_hash,
    });
    const t = await agent.actions.issueExecutionToken(p.action_id);
    const done = await agent.actions.reportResult(p.action_id, {
      execution_token: t.execution_token,
      outcome: "succeeded",
      cost: { state: "unknown" },
    });
    expect(done.execution_status).toBe("SUCCEEDED");
    const receipt = await agent.actions.receipt(p.action_id);
    expect(receipt.schema).toBe("levyrail.receipt.v1");
    // the agent's own word is not verification (hard rule 6)
    expect(receipt.evidence_level).toBe("self_reported");
    expect(receipt.verification.status).not.toBe("VERIFIED");
    // the money is a string of micro-units, never a number
    expect(typeof (await agent.budget.get()).held_micros).toBe("string");
  });

  it("lists only the key's own actions, page by page", async () => {
    const a = client(OTHER_AGENT);
    for (const n of ["one", "two", "three"]) await a.actions.propose(proposal(`list ${n}`));
    const mine: string[] = [];
    for await (const item of a.actions.listAll({ limit: 2 })) mine.push(item.action_id);
    expect(mine).toHaveLength(3);
    const theirs = [];
    for await (const item of client(AGENT).actions.listAll({ limit: 50 }))
      theirs.push(item.action_id);
    expect(theirs.some((id) => mine.includes(id))).toBe(false);
  });

  it("gives a problem as a LevyrailError with its code, and never the key", async () => {
    const e = (await client(AGENT)
      .actions.get("01900000-0000-7000-8000-000000000000")
      .catch((x: unknown) => x)) as LevyrailError;
    expect(e).toBeInstanceOf(LevyrailError);
    expect([e.status, e.code, e.attempts]).toEqual([404, "not_found", 1]);
    expect(JSON.stringify(e) + e.message + String(e.stack)).not.toContain(AGENT);
  });
});

describe("the retry rule against injected faults", () => {
  it("resends a create whose answer was lost, with the same key, and gets the same action", async () => {
    const before = mock.actions.size;
    mock.inject({ match: /^POST \/v1\/actions$/, fault: "drop_after" });
    const p = await client(AGENT).actions.propose(proposal("answer lost"));
    expect(p.action_id).toBeTruthy();
    expect(mock.actions.size).toBe(before + 1); // done once, not twice
    // the fault fired: the call was sent twice, with the same key
    const sent = mock.requests
      .filter((r) => r.method === "POST" && r.path === "/v1/actions")
      .slice(-2);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.headers["idempotency-key"]).toBeDefined();
    expect(sent[1]?.headers["idempotency-key"]).toBe(sent[0]?.headers["idempotency-key"]);
  });

  it("retries a read after a 503, and waits what a 429 asks", async () => {
    mock.requests.length = 0;
    mock.inject({ match: /^GET \/v1\/usage$/, fault: "503" });
    expect(await client(AGENT).usage.get()).toBeTruthy();
    expect(mock.requests.filter((r) => r.path === "/v1/usage")).toHaveLength(2); // the 503, then the answer
    slept.length = 0;
    mock.inject({ match: /^GET \/v1\/usage$/, fault: "429" });
    expect(await client(AGENT).usage.get()).toBeTruthy();
    expect(slept.length).toBe(1);
    expect(slept[0]).toBeGreaterThanOrEqual(1_000); // never sooner than Retry-After
  });

  it("never resends a call that changes state and has no key: the outcome is unknown", async () => {
    const agent = client(AGENT);
    const p = await agent.actions.propose(proposal("cancel me"));
    mock.requests.length = 0;
    mock.inject({ match: /\/cancel$/, fault: "drop_after" });
    const e = (await agent.actions
      .cancel(p.action_id)
      .catch((x: unknown) => x)) as LevyrailNetworkError;
    expect(e).toBeInstanceOf(LevyrailNetworkError);
    expect([e.outcomeUnknown, e.attempts]).toEqual([true, 1]);
    expect(mock.requests.filter((r) => r.path.endsWith("/cancel"))).toHaveLength(1);
    // settled by reading, not by repeating
    expect((await agent.actions.get(p.action_id)).status.authorization).toBe("CANCELLED");
  });
});

// F1 (docs/debut/f1-connectors-spec.md §8.5): a delegated `stripe.refund` run end to end. The mock
// plays the verifier: it reads the refunds it was given and the receipt shows that read.
describe("a connector action: stripe.refund", () => {
  const refund = {
    type: "stripe.refund",
    payload: {
      payment_intent: "pi_3Abc",
      amount: { amount_micros: "50000000", currency: "USD" },
      reason: "requested_by_customer",
    },
    // a refund costs Levyrail nothing: the estimate is a declared 0
    estimate: { amount_micros: "0", currency: "USD" },
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  };
  const run = async (
    refunds: (issuedSecond: number) => Parameters<typeof mock.setStripeRefunds>[0],
  ) => {
    const agent = client(AGENT);
    const p = await agent.actions.propose(refund);
    await client(HUMAN).actions.decide(p.action_id, {
      decision: "approve",
      snapshot_hash: p.snapshot_hash,
    });
    const t = await agent.actions.issueExecutionToken(p.action_id);
    const issued = Math.floor(
      Date.parse((await agent.actions.receipt(p.action_id)).execution.token?.issued_at ?? "") /
        1000,
    );
    mock.setStripeRefunds(refunds(issued));
    await agent.actions.reportResult(p.action_id, {
      execution_token: t.execution_token,
      outcome: "succeeded",
      external_action_id: "re_1",
      cost: { state: "unknown" },
    });
    return agent.actions.receipt(p.action_id);
  };
  const seed = (issued: number, over: Record<string, unknown> = {}) => ({
    id: "re_1",
    payment_intent: "pi_3Abc",
    amount: "5000",
    currency: "usd",
    status: "succeeded" as const,
    created: issued + 30,
    ...over,
  });

  it("is verified by a read of the refund, never by the agent's word", async () => {
    const r = await run((s) => [seed(s)]);
    expect(r.verification.status).toBe("VERIFIED");
    expect(r.evidence_level).toBe("verified");
    expect(r.verification.planned_checks).toEqual(["connector_read"]);
    expect(r.verification.results[0]).toMatchObject({
      check: "connector_read",
      result: "pass",
      evidence: { provider: "stripe", object_id: "re_1", amount_minor: "5000", currency: "USD" },
    });
  });

  it("shows a refund of another amount as a mismatch, and none found as unknown", async () => {
    const wrong = await run((s) => [seed(s, { amount: "4999" })]);
    expect(wrong.verification.status).toBe("FAILED");
    expect(wrong.evidence_level).toBe("self_reported");
    expect(wrong.verification.results[0]?.evidence).toMatchObject({ failed: "amount" });
    const none = await run(() => []);
    expect(none.verification.status).toBe("UNKNOWN");
    expect(none.evidence_level).toBe("self_reported");
    expect(none.verification.results[0]?.evidence).toMatchObject({
      error: "reported_not_in_payment",
    });
  });
});

// The connector example runs as a script, against this mock, and prints what the receipt says.
describe("examples/stripe-refund.ts", () => {
  const run = (agentKey: string, extra: Record<string, string>) =>
    execFileAsync("pnpm", ["exec", "tsx", "packages/sdk-ts/examples/stripe-refund.ts"], {
      cwd: fileURLToPath(new URL("../../..", import.meta.url)),
      timeout: 50_000,
      env: {
        ...process.env,
        LEVYRAIL_MOCK: "", // not the shell's: each run says whether it seeds the mock
        LEVYRAIL_BASE_URL: baseUrl,
        LEVYRAIL_API_KEY: agentKey,
        LEVYRAIL_HUMAN_KEY: HUMAN,
        ...extra,
      },
    });

  it("is verified when the refund is there, and only self-reported when it is not", async () => {
    const seen = await run(mockKey("agent", 7), { LEVYRAIL_MOCK: "1" });
    expect(seen.stdout).toContain("receipt verified VERIFIED");
    expect(seen.stdout).toContain("read pass re_1");
    mock.setStripeRefunds([]);
    const blind = await run(mockKey("agent", 8), {});
    expect(blind.stdout).toContain("receipt self_reported UNKNOWN");
  }, 60_000);
});

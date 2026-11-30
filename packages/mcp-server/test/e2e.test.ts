// The three tools over real HTTP, against the mock API of tests/contract/mock (held to the OpenAPI
// document by its own tests): an agent proposes, a person approves with their own key, the agent
// takes its token and reports, and reads the budget and the receipt through the server.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@levyrail/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail } from "../../../tests/contract/mock/server.js";
import { createLevyrailServer } from "../src/server.js";

const AGENT_KEY = "lr_test_agent_aaaaaaaaaaaa";
const HUMAN_KEY = "lr_test_human_cccccccccccc";

let mock: MockLevyrail;
let url: string;
beforeAll(async () => {
  mock = new MockLevyrail();
  url = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

async function connect() {
  const sdk = createClient({ apiKey: AGENT_KEY, baseUrl: url, maxRetries: 0 });
  const server = createLevyrailServer(sdk);
  const client = new Client({ name: "agent", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0]?.text ?? "";
    return { isError: res.isError === true, json: JSON.parse(text) as Record<string, unknown> };
  };
  return { sdk, call };
}

const PROPOSAL = {
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "Create order" },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
};

describe("an agent behind the MCP server", () => {
  it("proposes, waits for a person, runs, reports, and reads the receipt", async () => {
    const { sdk, call } = await connect();
    const proposed = await call("propose_action", PROPOSAL);
    expect(proposed.isError).toBe(false);
    expect((proposed.json.policy as { decision: string }).decision).toBe("REQUIRE_APPROVAL");
    const id = proposed.json.action_id as string;

    // the agent has no tool that approves; a person does it with their own key
    await createClient({ apiKey: HUMAN_KEY, baseUrl: url }).actions.decide(id, {
      decision: "approve",
      snapshot_hash: proposed.json.snapshot_hash as string,
    });
    const token = await sdk.actions.issueExecutionToken(id);
    await sdk.actions.reportResult(id, {
      execution_token: token.execution_token,
      outcome: "succeeded",
      cost: {
        state: "reported",
        items: [{ provider_id: "stripe", provider_request_id: "req_mcp_1", amount_micros: "8341" }],
      },
    });

    const receipt = await call("get_receipt", { action_id: id });
    expect(receipt.isError).toBe(false);
    expect(receipt.json.receipt_id).toBe(`rcpt_${id}`);
    expect(receipt.json.evidence_level).toBe("self_reported"); // never `verified` by the customer's word
    expect((receipt.json.cost as { total: unknown }).total).toEqual({
      state: "known",
      amount_micros: "8341",
    });

    const budget = await call("check_budget", { currency: "USD" });
    expect(budget.json.spent_micros).toBe("8341");
    expect(budget.json.blocked).toBe(false);
  });

  it("says the same thing twice when the agent repeats a proposal with its key", async () => {
    const { call } = await connect();
    const first = await call("propose_action", { ...PROPOSAL, idempotency_key: "mcp-run-1" });
    const again = await call("propose_action", { ...PROPOSAL, idempotency_key: "mcp-run-1" });
    expect(again.json).toEqual(first.json);
    const other = await call("propose_action", {
      ...PROPOSAL,
      payload: { ...PROPOSAL.payload, summary: "another" },
      idempotency_key: "mcp-run-1",
    });
    expect(other.isError).toBe(true);
    expect((other.json.error as { code: string }).code).toBe("idempotency_key_mismatch");
  });

  it("reads another agent's action as not found, and a refused call as the API's problem", async () => {
    const { call } = await connect();
    const none = await call("get_receipt", { action_id: "01900000-0000-7000-8000-0000000000ff" });
    expect(none.isError).toBe(true);
    expect((none.json.error as { code: string; status: number }).code).toBe("not_found");
    const bad = await call("check_budget", { currency: "EUR" });
    expect((bad.json.error as { code: string }).code).toBe("not_found"); // no budget in that currency
  });

  it("shows a dropped connection on a read as a network error with nothing to settle", async () => {
    const { call } = await connect();
    mock.inject({ match: /GET \/v1\/budget/, fault: "drop" });
    const dropped = await call("check_budget", {});
    expect(dropped.json).toEqual({
      error: { code: "network_error", outcome_unknown: false, timed_out: false },
    });
  });

  it("lets the agent settle a proposal whose answer was lost: the same key gives the action that exists", async () => {
    const { call } = await connect();
    const before = mock.actions.size;
    mock.inject({ match: /POST \/v1\/actions$/, fault: "drop_after" });
    const body = {
      ...PROPOSAL,
      payload: { ...PROPOSAL.payload, summary: "answer lost" },
    };
    const lost = await call("propose_action", body);
    expect(lost.isError).toBe(true);
    const error = lost.json.error as {
      code: string;
      outcome_unknown: boolean;
      idempotency_key: string;
    };
    expect([error.code, error.outcome_unknown]).toEqual(["network_error", true]);
    expect(mock.actions.size).toBe(before + 1); // done, and nobody was told
    const settled = await call("propose_action", {
      ...body,
      idempotency_key: error.idempotency_key,
    });
    expect(settled.isError).toBe(false);
    expect(mock.actions.size).toBe(before + 1); // not a second action
    expect(settled.json.action_id).toBeDefined();
  });
});

// The action provider (ADR-024 §2.2, §4): the six actions under pinned names, the same answers as
// the MCP server's over the same strict mock of the public API (tests/contract/mock), `report_result`
// refused for an `x402.payment` action, the networks of the closed list, two tenants, and no key in
// any text.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "@levyrail/mcp-server";
import { createClient, TOOL_DESCRIPTIONS } from "@levyrail/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { ACTION_NAMES, caip2, levyrailActionProvider, type Action } from "../src/index.js";

const AGENT = mockKey("agent", 1);
const OTHER = mockKey("agent", 2);
const MISSING = "01900000-0000-7000-8000-000000000000";
const noSleep = () => Promise.resolve();

let orgA: MockLevyrail;
let urlA: string;
let orgB: MockLevyrail;
let urlB: string;
/** Every text either side gave back, for the key scan. */
const seen: string[] = [];

beforeAll(async () => {
  orgA = new MockLevyrail({ decision: "ALLOW" });
  urlA = await orgA.start();
  orgB = new MockLevyrail({ decision: "ALLOW" });
  urlB = await orgB.start();
});
afterAll(async () => {
  await Promise.all([orgA.stop(), orgB.stop()]);
});

const actions = (apiKey: string, baseUrl: string): Map<string, Action> =>
  new Map(
    levyrailActionProvider({ apiKey, baseUrl, sleep: noSleep })
      .getActions()
      .map((a) => [a.name, a]),
  );
async function agentkit(apiKey: string, url: string, name: string, args: unknown) {
  const action = actions(apiKey, url).get(name);
  if (action === undefined) throw new Error(`no action ${name}`);
  const text = await action.invoke(args);
  seen.push(text);
  return text;
}

async function mcp(apiKey: string, url: string, name: string, args: Record<string, unknown>) {
  const server = createServer(createClient({ apiKey, baseUrl: url, sleep: noSleep }), { apiKey });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const r = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text: string }[];
  };
  const texts = r.content.map((c) => c.text);
  seen.push(...texts);
  return (r.isError === true ? "Error: " : "") + texts.join("\n\n");
}

const proposal = (summary: string, key: string) => ({
  type: "http.request",
  payload: { method: "POST", url: "https://api.example.com/v1/orders", summary },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  idempotency_key: key,
});
const idOf = (text: string) =>
  (JSON.parse(text.split("\n\n")[0] ?? "") as { action_id: string }).action_id;

describe("the provider", () => {
  it("is named levyrail and lists the six actions under exactly these names", () => {
    const provider = levyrailActionProvider({ apiKey: AGENT, baseUrl: urlA });
    expect(provider.name).toBe("levyrail");
    expect(provider.actionProviders).toEqual([]);
    const list = provider.getActions();
    expect(list.map((a) => a.name)).toEqual([
      "propose_action",
      "check_budget",
      "get_action",
      "list_actions",
      "report_result",
      "get_receipt",
    ]);
    expect(ACTION_NAMES).toEqual(list.map((a) => a.name));
    for (const a of list)
      expect(a.description).toBe(TOOL_DESCRIPTIONS[a.name as keyof typeof TOOL_DESCRIPTIONS]);
  });

  it.each([
    [{ protocolFamily: "evm", chainId: "8453" }, "eip155:8453"],
    [{ protocolFamily: "evm", chainId: "84532", networkId: "base-sepolia" }, "eip155:84532"],
    [
      { protocolFamily: "svm", networkId: "solana-mainnet" },
      "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    ],
    [
      { protocolFamily: "svm", networkId: "solana-devnet" },
      "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    ],
    [{ protocolFamily: "evm", chainId: "1" }, undefined],
    [{ protocolFamily: "evm", networkId: "base-mainnet" }, undefined],
    [{ protocolFamily: "svm", networkId: "solana-testnet" }, undefined],
    [{ protocolFamily: "svm", chainId: "8453" }, undefined],
    [{ protocolFamily: "evm", chainId: "toString" }, undefined],
    [{ protocolFamily: "svm", networkId: "__proto__" }, undefined],
    [{ protocolFamily: "bitcoin", networkId: "solana-mainnet" }, undefined],
  ])("maps %j to %s, and supports only the closed list", (network, id) => {
    expect(caip2(network)).toBe(id);
    expect(levyrailActionProvider({ apiKey: AGENT, baseUrl: urlA }).supportsNetwork(network)).toBe(
      id !== undefined,
    );
  });

  it("refuses an input its schema refuses, before any request", async () => {
    const before = orgA.requests.length;
    const text = await agentkit(AGENT, urlA, "get_action", { action_id: "123", org_id: "x" });
    expect(orgA.requests.length).toBe(before);
    expect(text.startsWith("Error: ")).toBe(true);
    const f = JSON.parse(text.slice("Error: ".length)) as {
      code: string;
      errors: { path: string[] }[];
    };
    expect(f.code).toBe("invalid_request");
    expect(f.errors.map((e) => e.path.join("."))).toEqual(
      expect.arrayContaining(["action_id", ""]),
    );
  });
});

describe("a refused input that names the key", () => {
  it("is given back with the key taken out", async () => {
    // zod names an unknown field in its message: here the field is the key itself
    const text = await agentkit(AGENT, urlA, "check_budget", { [AGENT]: 1 });
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(AGENT);
  });
});

describe("the same answers as the MCP server", () => {
  it("for a proposal and its replay, a read, a list, the budget and the receipt", async () => {
    const args = proposal("same", "same-key-1");
    const first = await mcp(AGENT, urlA, "propose_action", args);
    expect(await agentkit(AGENT, urlA, "propose_action", args)).toBe(first);
    const id = idOf(first);
    expect(first).toContain("A proposal is not permission. ALLOW");
    for (const [name, input] of [
      ["get_action", { action_id: id }],
      ["get_receipt", { action_id: id }],
      ["list_actions", { limit: 5 }],
      ["check_budget", {}],
      ["get_action", { action_id: MISSING }],
      ["check_budget", { currency: "EUR" }],
    ] as const) {
      const a = await mcp(AGENT, urlA, name, input);
      expect(await agentkit(AGENT, urlA, name, input), name).toBe(a);
    }
  });

  it("for a report and its replay: one token, one report, the token in no text", async () => {
    const id = idOf(await agentkit(AGENT, urlA, "propose_action", proposal("report", "report-1")));
    const args = { action_id: id, outcome: "succeeded", external_action_id: "ext-1" };
    const first = await agentkit(AGENT, urlA, "report_result", args);
    expect(await mcp(AGENT, urlA, "report_result", args)).toBe(first);
    expect(JSON.parse(first)).toMatchObject({ action_id: id, execution_status: "SUCCEEDED" });
    const posts = (re: RegExp) =>
      orgA.requests.filter((r) => r.method === "POST" && re.test(r.path));
    expect(posts(new RegExp(`/v1/actions/${id}/execution-token$`))).toHaveLength(2);
    expect(posts(new RegExp(`/v1/actions/${id}/result$`))).toHaveLength(2);
    const token = orgA.actions.get(id)?.token?.answer.execution_token;
    expect(token).toBeTruthy();
    expect(seen.join("\n")).not.toContain(token);
  });
});

describe("report_result for an x402.payment action", () => {
  it("is refused, names pay_x402, and asks for no token", async () => {
    const id = idOf(await agentkit(AGENT, urlA, "propose_action", proposal("x402", "x402-1")));
    // the mock proposes no x402.payment action: the stored action's type is set to one
    const stored = orgA.actions.get(id);
    expect(stored).toBeDefined();
    (stored?.snapshot as { action_type: string }).action_type = "x402.payment";
    const before = orgA.requests.length;
    const text = await agentkit(AGENT, urlA, "report_result", {
      action_id: id,
      outcome: "succeeded",
    });
    expect(text).toBe(
      "Error: This is an x402.payment action: it is reported only by pay_x402, which pays it and " +
        "reports what was paid. Nothing was reported.",
    );
    expect(orgA.requests.slice(before).map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET /v1/actions/${id}`,
    ]);
  });

  it("stops when the action cannot be read, with that error and no token", async () => {
    const before = orgA.requests.length;
    const text = await agentkit(AGENT, urlA, "report_result", {
      action_id: MISSING,
      outcome: "failed",
    });
    expect(JSON.parse(text.slice("Error: ".length))).toMatchObject({
      code: "not_found",
      status: 404,
      outcome_unknown: false,
      idempotency_key: null,
      step: "read",
    });
    expect(orgA.requests.slice(before).map((r) => r.method)).toEqual(["GET"]);
  });
});

describe("a read that fails with the key in its answer", () => {
  it("gives back the error with the key taken out", async () => {
    // an answer that writes the key back, as no answer of the API should
    const echo: typeof fetch = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            type: "about:blank",
            title: "Invalid",
            status: 422,
            code: "validation_failed",
            errors: [{ path: "/id", message: `not ${AGENT}` }],
          }),
          { status: 422, headers: { "content-type": "application/problem+json" } },
        ),
      );
    const provider = levyrailActionProvider({ apiKey: AGENT, baseUrl: urlA, fetch: echo });
    const report = provider.getActions().find((a) => a.name === "report_result");
    const text = await report?.invoke({ action_id: MISSING, outcome: "failed" });
    expect(text).toContain('"step":"read"');
    expect(text).toContain("not [redacted]");
    expect(text).not.toContain(AGENT);
  });
});

describe("two tenants", () => {
  it("each key sees only its own actions, in its own org", async () => {
    const mine = idOf(await agentkit(AGENT, urlA, "propose_action", proposal("mine", "tenant-1")));
    const theirs = idOf(
      await agentkit(OTHER, urlB, "propose_action", proposal("theirs", "tenant-1")),
    );
    expect(theirs).not.toBe(mine);
    for (const [key, url, other] of [
      [AGENT, urlA, theirs],
      [OTHER, urlB, mine],
      [OTHER, urlA, mine],
    ] as const) {
      const text = await agentkit(key, url, "get_action", { action_id: other });
      expect(JSON.parse(text.slice("Error: ".length))).toMatchObject({ code: "not_found" });
    }
    const listA = await agentkit(AGENT, urlA, "list_actions", { limit: 100 });
    const listB = await agentkit(OTHER, urlB, "list_actions", { limit: 100 });
    expect(listA).toContain(mine);
    expect(listA).not.toContain(theirs);
    expect(listB).toContain(theirs);
    expect(listB).not.toContain(mine);
  });
});

describe("no text holds a key", () => {
  it("in any answer either side gave", () => {
    expect(seen.length).toBeGreaterThan(20);
    for (const key of [AGENT, OTHER]) expect(seen.join("\n")).not.toContain(key);
  });
});

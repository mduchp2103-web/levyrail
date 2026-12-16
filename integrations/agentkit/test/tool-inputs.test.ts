// The two builders of the tools' inputs (ADR-024 §2.2): zod 3 here, zod 4 in the MCP server, both
// from `TOOL_INPUTS` of `@levyrail/sdk`. They accept and refuse the same table, bounds included,
// parse to the same values, and give the same JSON Schema after a stable key sort. Money is never a
// number in either: an amount is a decimal string of micro-units (rule 1).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, toolInput as zod4Input } from "@levyrail/mcp-server";
import { createClient, TOOL_INPUTS, type ToolName } from "@levyrail/sdk";
import { zodToJsonSchema } from "zod-to-json-schema";
import { describe, expect, it } from "vitest";
import { toolInput as zod3Input } from "../src/tool-inputs.js";

const ID = "0190a000-0000-7000-8000-00000000000a";
const propose = {
  type: "http.request",
  payload: { url: "https://example.com" },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: "2030-01-01T00:00:00Z",
};
const item = { provider_id: "openai", provider_request_id: "req-1", amount_micros: "7" };
const items = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ ...item, provider_request_id: `r${String(i)}` }));
const withProto = (): Record<string, unknown> => {
  const p = JSON.parse('{"__proto__": {"x": 1}, "a": 1}') as Record<string, unknown>;
  return { ...propose, payload: p };
};

/** Each row: the tool, the input, and whether both builders must accept it. */
const TABLE: readonly (readonly [ToolName, string, unknown, boolean])[] = [
  ["propose_action", "a full proposal", propose, true],
  [
    "propose_action",
    "with its mode and key",
    { ...propose, execution_mode: "delegated", idempotency_key: "k ~1" },
    true,
  ],
  [
    "propose_action",
    "an amount as a number",
    { ...propose, estimate: { amount_micros: 250000, currency: "USD" } },
    false,
  ],
  [
    "propose_action",
    "an amount with a fraction",
    { ...propose, estimate: { amount_micros: "1.5", currency: "USD" } },
    false,
  ],
  [
    "propose_action",
    "an amount with a leading zero",
    { ...propose, estimate: { amount_micros: "01", currency: "USD" } },
    false,
  ],
  [
    "propose_action",
    "an amount of 30 digits",
    { ...propose, estimate: { amount_micros: "9".repeat(30), currency: "USD" } },
    true,
  ],
  [
    "propose_action",
    "an amount of 31 digits",
    { ...propose, estimate: { amount_micros: "9".repeat(31), currency: "USD" } },
    false,
  ],
  [
    "propose_action",
    "a lower-case currency",
    { ...propose, estimate: { amount_micros: "1", currency: "usd" } },
    false,
  ],
  ["propose_action", "a payload with its own __proto__", withProto(), false],
  ["propose_action", "a payload that is a list", { ...propose, payload: [1] }, false],
  ["propose_action", "an org id", { ...propose, org_id: ID }, false],
  ["propose_action", "an unknown mode", { ...propose, execution_mode: "auto" }, false],
  ["propose_action", "a key of 255", { ...propose, idempotency_key: "k".repeat(255) }, true],
  ["propose_action", "a key of 256", { ...propose, idempotency_key: "k".repeat(256) }, false],
  ["propose_action", "a key with a tab", { ...propose, idempotency_key: "a\tb" }, false],
  ["propose_action", "no estimate", { ...propose, estimate: undefined }, false],
  ["check_budget", "nothing", {}, true],
  ["check_budget", "a currency", { currency: "EUR" }, true],
  ["check_budget", "a currency of 4", { currency: "EURO" }, false],
  ["check_budget", "a client id", { client_id: ID }, false],
  ["get_receipt", "an id", { action_id: ID }, true],
  ["get_receipt", "an upper-case id", { action_id: ID.toUpperCase() }, true],
  ["get_receipt", "not an id", { action_id: "123" }, false],
  ["get_action", "an id", { action_id: ID }, true],
  ["get_action", "no id", {}, false],
  ["list_actions", "nothing", {}, true],
  [
    "list_actions",
    "every filter",
    {
      approval_status: "PENDING",
      execution_status: "UNKNOWN",
      verification_status: "VERIFIED",
      execution_mode: "managed",
      type: "http.request",
      limit: 100,
      cursor: "abc_-1",
    },
    true,
  ],
  ["list_actions", "a limit of 0", { limit: 0 }, false],
  ["list_actions", "a limit of 1", { limit: 1 }, true],
  ["list_actions", "a limit of 101", { limit: 101 }, false],
  ["list_actions", "a limit of 1.5", { limit: 1.5 }, false],
  ["list_actions", "a limit as text", { limit: "5" }, false],
  ["list_actions", "the API's own filter name", { authorization_status: "PENDING" }, false],
  ["list_actions", "an unknown status", { approval_status: "DONE" }, false],
  ["list_actions", "a type without a dot", { type: "http" }, false],
  ["list_actions", "a cursor with a slash", { cursor: "a/b" }, false],
  ["report_result", "an outcome", { action_id: ID, outcome: "succeeded" }, true],
  [
    "report_result",
    "cost unknown",
    { action_id: ID, outcome: "unknown", cost: { state: "unknown" } },
    true,
  ],
  [
    "report_result",
    "cost reported",
    {
      action_id: ID,
      outcome: "failed",
      external_action_id: "x-1",
      cost: { state: "reported", items: [item] },
    },
    true,
  ],
  [
    "report_result",
    "50 items",
    { action_id: ID, outcome: "failed", cost: { state: "reported", items: items(50) } },
    true,
  ],
  [
    "report_result",
    "51 items",
    { action_id: ID, outcome: "failed", cost: { state: "reported", items: items(51) } },
    false,
  ],
  [
    "report_result",
    "items with cost unknown",
    { action_id: ID, outcome: "failed", cost: { state: "unknown", items: [item] } },
    false,
  ],
  [
    "report_result",
    "cost reported without items",
    { action_id: ID, outcome: "failed", cost: { state: "reported" } },
    false,
  ],
  [
    "report_result",
    "the largest amount",
    {
      action_id: ID,
      outcome: "failed",
      cost: { state: "reported", items: [{ ...item, amount_micros: "9223372036854775807" }] },
    },
    true,
  ],
  [
    "report_result",
    "one more than the largest",
    {
      action_id: ID,
      outcome: "failed",
      cost: { state: "reported", items: [{ ...item, amount_micros: "9223372036854775808" }] },
    },
    false,
  ],
  [
    "report_result",
    "an amount as a number",
    {
      action_id: ID,
      outcome: "failed",
      cost: { state: "reported", items: [{ ...item, amount_micros: 7 }] },
    },
    false,
  ],
  [
    "report_result",
    "a token",
    { action_id: ID, outcome: "succeeded", execution_token: "t" },
    false,
  ],
  ["report_result", "an unknown outcome word", { action_id: ID, outcome: "done" }, false],
  [
    "report_result",
    "an external id with a space",
    { action_id: ID, outcome: "succeeded", external_action_id: "a b" },
    false,
  ],
  [
    "report_result",
    "an item with an extra field",
    {
      action_id: ID,
      outcome: "failed",
      cost: { state: "reported", items: [{ ...item, currency: "USD" }] },
    },
    false,
  ],
];

describe("the zod 3 and zod 4 builders", () => {
  it("cover every tool in the table", () => {
    expect(new Set(TABLE.map(([n]) => n))).toEqual(new Set(Object.keys(TOOL_INPUTS)));
  });

  it.each(TABLE)("%s, %s: the same answer from both", (name, _, input, accepted) => {
    const three = zod3Input(name).safeParse(input);
    const four = zod4Input(name).safeParse(input);
    expect(three.success).toBe(accepted);
    expect(four.success).toBe(accepted);
    if (three.success && four.success) expect(three.data).toStrictEqual(four.data);
  });
});

/** Sorted keys, and zod 4's `propertyNames: {type: string}` left out: every JSON key is a string. */
function stable(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(stable);
  if (typeof schema !== "object" || schema === null) return schema;
  const entries = Object.entries(schema as Record<string, unknown>)
    .filter(([k, v]) => !(k === "propertyNames" && JSON.stringify(v) === '{"type":"string"}'))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries.map(([k, v]) => [k, stable(v)]));
}

describe("the JSON Schema an agent sees", () => {
  it("is the same from both, after a stable key sort", async () => {
    const server = createServer(createClient({ apiKey: "k", baseUrl: "http://127.0.0.1:1" }), {
      apiKey: "k",
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    for (const name of Object.keys(TOOL_INPUTS) as ToolName[]) {
      const mcp = tools.find((t) => t.name === name)?.inputSchema;
      expect(mcp, name).toBeDefined();
      expect(JSON.stringify(stable(zodToJsonSchema(zod3Input(name)))), name).toBe(
        JSON.stringify(stable(mcp)),
      );
    }
  });

  it("states every amount as a string with the micro-units pattern, never a number", () => {
    const amounts: unknown[] = [];
    const walk = (v: unknown): void => {
      if (typeof v !== "object" || v === null) return;
      for (const [k, w] of Object.entries(v)) {
        if (k === "amount_micros") amounts.push(w);
        walk(w);
      }
    };
    for (const name of Object.keys(TOOL_INPUTS) as ToolName[])
      walk(zodToJsonSchema(zod3Input(name)));
    expect(amounts).toHaveLength(2);
    for (const a of amounts)
      expect(a).toStrictEqual({
        type: "string",
        pattern: "^(0|[1-9][0-9]{0,29})$",
        description: "Whole micro-units (1e-6) as a decimal string, never a number.",
      });
  });
});

// The two read-only tools, `get_action` and `list_actions` (docs/integrations/mcp-server.md), against
// the strict mock of the public API (tests/contract/mock) through a real MCP client.
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient } from "@levyrail/sdk";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { createServer } from "../src/index.js";
import { LIST_FILTERS } from "../src/server.js";

const AGENT = mockKey("agent", 1);
const OTHER_AGENT = mockKey("agent", 2);
const MISSING = "01900000-0000-7000-8000-000000000000";

let mock: MockLevyrail;
let baseUrl: string;
/** Every text any tool gave back, for the key scan. */
const seen: string[] = [];

interface Result {
  readonly isError?: boolean;
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
}

async function connect(apiKey = AGENT, fetchImpl?: typeof fetch) {
  const sdk = createClient({
    apiKey,
    baseUrl,
    sleep: () => Promise.resolve(),
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
  });
  const server = createServer(sdk, { apiKey });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as unknown as Result;
  for (const c of r.content) seen.push(c.text);
  return r;
}
const json = (r: Result): unknown => JSON.parse(r.content[0]?.text ?? "");
/** What the API itself answers, read without the MCP server. */
async function direct(path: string, key = AGENT): Promise<unknown> {
  const res = await fetch(`${baseUrl}${path}`, { headers: { authorization: `Bearer ${key}` } });
  expect(res.status).toBe(200);
  return res.json();
}
async function propose(client: Client, summary: string): Promise<string> {
  const r = await call(client, "propose_action", {
    type: "http.request",
    payload: { method: "POST", url: "https://api.example.com/v1/orders", summary },
    estimate: { amount_micros: "250000", currency: "USD" },
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  });
  expect(r.isError).toBeFalsy();
  return (json(r) as { action_id: string }).action_id;
}

beforeAll(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

describe("get_action and list_actions", () => {
  it("are listed as read-only, with a strict input schema", async () => {
    const { tools } = await (await connect()).listTools();
    for (const name of ["get_action", "list_actions"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true });
      expect(tool?.inputSchema).toMatchObject({ additionalProperties: false });
    }
  });

  it("list filters are exactly the enums of the published API (apps/api/openapi.json)", () => {
    const spec = JSON.parse(
      readFileSync(new URL("../../../apps/api/openapi.json", import.meta.url), "utf8"),
    ) as {
      paths: Record<
        string,
        { get: { parameters: { name: string; schema: { enum?: string[] } }[] } }
      >;
    };
    const params = spec.paths["/v1/actions"]?.get.parameters ?? [];
    for (const [name, values] of Object.entries(LIST_FILTERS))
      expect(params.find((p) => p.name === name)?.schema.enum).toEqual(values);
  });

  it("get_action sends GET /v1/actions/{id} and passes the answer through unchanged", async () => {
    const client = await connect();
    const id = await propose(client, "status one");
    const before = mock.requests.length;
    const r = await call(client, "get_action", { action_id: id });
    expect(r.isError).toBeFalsy();
    expect(mock.requests.slice(before).map((q) => `${q.method} ${q.path}`)).toEqual([
      `GET /v1/actions/${id}`,
    ]);
    expect(json(r)).toEqual(await direct(`/v1/actions/${id}`));
  });

  it("list_actions sends the filters as the query and passes the page through unchanged", async () => {
    const client = await connect();
    await propose(client, "list one");
    await propose(client, "list two");
    const before = mock.requests.length;
    const r = await call(client, "list_actions", {
      approval_status: "PENDING",
      type: "http.request",
      limit: 1,
    });
    expect(r.isError).toBeFalsy();
    const sent = mock.requests.slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe("GET");
    const url = new URL(sent[0]?.path ?? "", baseUrl);
    expect(url.pathname).toBe("/v1/actions");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      authorization_status: "PENDING",
      type: "http.request",
      limit: "1",
    });
    const page = json(r) as { data: unknown[]; next_cursor: string | null };
    expect(page).toEqual(await direct(sent[0]?.path ?? ""));
    expect(page.data).toHaveLength(1);
    // one page only: the server never follows the cursor by itself
    expect(page.next_cursor).not.toBeNull();
    const next = await call(client, "list_actions", { limit: 1, cursor: page.next_cursor });
    expect(json(next)).toEqual(await direct(`/v1/actions?limit=1&cursor=${page.next_cursor}`));
  });

  it("an agent sees only its own actions, and another agent's action is not found", async () => {
    const mine = await connect(AGENT);
    const theirs = await connect(OTHER_AGENT);
    const a = await propose(mine, "owned by one");
    const b = await propose(theirs, "owned by two");
    const ids = async (c: Client) =>
      (
        json(await call(c, "list_actions", { limit: 100 })) as { data: { action_id: string }[] }
      ).data.map((d) => d.action_id);
    expect(await ids(mine)).toContain(a);
    expect(await ids(mine)).not.toContain(b);
    expect(await ids(theirs)).toEqual([b]);
    for (const [c, id] of [
      [mine, b],
      [theirs, a],
    ] as const) {
      const r = await call(c, "get_action", { action_id: id });
      expect(r.isError).toBe(true);
      expect(json(r)).toMatchObject({ code: "not_found", status: 404 });
    }
    const gone = await call(mine, "get_action", { action_id: MISSING });
    expect(json(gone)).toMatchObject({ code: "not_found", status: 404 });
  });

  it.each([
    ["get_action", {}],
    ["get_action", { action_id: "not-a-uuid" }],
    ["get_action", { action_id: MISSING, extra: 1 }],
    ["list_actions", { approval_status: "pending" }],
    // the API's name is not a field of the tool: no tool field may name auth
    ["list_actions", { authorization_status: "PENDING" }],
    ["list_actions", { execution_status: "DONE" }],
    ["list_actions", { verification_status: "PASSED" }],
    ["list_actions", { execution_mode: "hosted" }],
    ["list_actions", { type: "HTTP.request" }],
    ["list_actions", { limit: 0 }],
    ["list_actions", { limit: 101 }],
    ["list_actions", { limit: 2.5 }],
    ["list_actions", { cursor: "a/b" }],
    ["list_actions", { org_id: "01900000-0000-7000-8000-00000000000a" }],
  ])("%s refuses %j before any request", async (name, args) => {
    const client = await connect();
    const before = mock.requests.length;
    const r = await call(client, name, args);
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toMatch(
      new RegExp(`MCP error -32602: Input validation error: Invalid arguments for tool ${name}:`),
    );
    expect(mock.requests.length).toBe(before);
  });

  it("a key without actions:read gets the API's 403, redacted, not an empty list", async () => {
    // The mock gives every key actions:read; this answer is the one apps/api/src/auth.ts sends.
    const refuse: typeof fetch = (input) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            type: "https://levyrail.com/problems/forbidden_scope",
            title: "Credentials lack the required scope",
            status: 403,
            code: "forbidden_scope",
            detail: `requires scope actions:read (${AGENT})`,
            instance: new URL(input instanceof Request ? input.url : String(input)).pathname,
            retryable: false,
          }),
          { status: 403, headers: { "content-type": "application/problem+json" } },
        ),
      );
    const client = await connect(AGENT, refuse);
    for (const [name, args] of [
      ["list_actions", {}],
      ["get_action", { action_id: MISSING }],
    ] as const) {
      const r = await call(client, name, args);
      expect(r.isError).toBe(true);
      expect(json(r)).toMatchObject({ code: "forbidden_scope", status: 403, retryable: false });
      expect(r.content.map((c) => c.text).join("")).not.toContain(AGENT);
    }
  });

  it("no output holds an API key", () => {
    expect(seen.length).toBeGreaterThan(0);
    for (const t of seen) {
      expect(t).not.toContain(AGENT);
      expect(t).not.toContain(OTHER_AGENT);
    }
  });
});

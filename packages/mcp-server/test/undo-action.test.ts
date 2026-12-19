// `undo_action` (ADR-020 §3.6, spec §4.1b, docs/integrations/mcp-server.md): it proposes the undo
// with one key per call, made here so an unknown outcome can name it; it returns the API's reply
// and the decision note, and a refusal carries its `reason`. Against the strict mock of the public
// API (tests/contract/mock), which refuses every undo, and a stub client for the other answers.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LevyrailError,
  LevyrailNetworkError,
  createClient,
  type LevyrailClient,
} from "@levyrail/sdk";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { createServer } from "../src/index.js";

const AGENT = mockKey("agent", 1);
const ID = "01900000-0000-7000-8000-000000000000";
const UNDO = "01900000-0000-7000-8000-000000000001";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Result {
  readonly isError?: boolean;
  readonly content: readonly { readonly text: string }[];
}
type Undo = LevyrailClient["actions"]["undo"];

async function connect(sdk: LevyrailClient) {
  const server = createServer(sdk, { apiKey: AGENT });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const call = async (client: Client, args: Record<string, unknown>) =>
  (await client.callTool({ name: "undo_action", arguments: args })) as unknown as Result;
const json = (r: Result): Record<string, unknown> =>
  JSON.parse(r.content[0]?.text ?? "") as Record<string, unknown>;

/** A client whose `actions.undo` is `undo`, recording each call. */
/** Any reply, of any shape: the tool must hand back what it receives. */
function stub(undo: (...args: Parameters<Undo>) => Promise<unknown>) {
  const calls: Parameters<Undo>[] = [];
  const sdk = {
    actions: {
      undo: (...args: Parameters<Undo>) => {
        calls.push(args);
        return undo(...args) as ReturnType<Undo>;
      },
    },
  } as unknown as LevyrailClient;
  return { sdk, calls };
}
const pending = {
  action_id: UNDO,
  snapshot_hash: "a".repeat(64),
  policy: { version: 3, decision: "REQUIRE_APPROVAL" },
  undoes: ID,
};

let mock: MockLevyrail;
let url: string;
beforeAll(async () => {
  mock = new MockLevyrail({ decision: "ALLOW" });
  url = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

describe("undo_action", () => {
  it("is listed with a strict input of action_id, summary and idempotency_key", async () => {
    const { tools } = await (await connect(stub(() => Promise.resolve(pending)).sdk)).listTools();
    const t = tools.find((x) => x.name === "undo_action");
    const input = t?.inputSchema as unknown as {
      properties: object;
      required: string[];
      additionalProperties: unknown;
    };
    expect(Object.keys(input.properties)).toEqual(["action_id", "summary", "idempotency_key"]);
    expect([input.required, input.additionalProperties]).toEqual([["action_id"], false]);
    expect(t?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it("proposes the undo with a key it made and returns the reply and the decision note", async () => {
    const { sdk, calls } = stub(() => Promise.resolve(pending));
    const client = await connect(sdk);
    const r = await call(client, { action_id: ID, summary: "wrong price" });
    expect(r.isError).toBeFalsy();
    expect(json(r)).toEqual(pending);
    expect(r.content[1]?.text).toBe(
      "A proposal is not permission. REQUIRE_APPROVAL: a person must still decide. Do not act on it until it is approved.",
    );
    await call(client, { action_id: ID });
    expect(calls.map(([id, body]) => [id, body])).toEqual([
      [ID, { summary: "wrong price" }],
      [ID, {}],
    ]);
    const keys = calls.map(([, , o]) => o?.idempotencyKey);
    expect(keys.every((k) => typeof k === "string" && UUID.test(k))).toBe(true);
    // one key per call: a second call is a new proposal, not a replay of the first
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("hands back the key of an unknown outcome, and a repeat with it sends that key", async () => {
    const { sdk, calls } = stub((_id, _body, o) =>
      calls.length === 1
        ? Promise.reject(
            new LevyrailNetworkError({
              timedOut: true,
              outcomeUnknown: true,
              attempts: 1,
              ...(o?.idempotencyKey === undefined ? {} : { idempotencyKey: o.idempotencyKey }),
            }),
          )
        : Promise.resolve(pending),
    );
    const client = await connect(sdk);
    const first = await call(client, { action_id: ID });
    expect(first.isError).toBe(true);
    const f = json(first);
    expect([f.code, f.outcome_unknown]).toEqual(["timeout", true]);
    expect(f.idempotency_key).toBe(calls[0]?.[2]?.idempotencyKey);
    expect(first.content[1]?.text).toContain("Repeat the same call with the same idempotency_key");
    const again = await call(client, { action_id: ID, idempotency_key: f.idempotency_key });
    expect(again.isError).toBeFalsy();
    expect(calls[1]?.[2]?.idempotencyKey).toBe(f.idempotency_key);
  });

  it("names DENY, and a reply of no known decision, or ALLOW, is not allowed", async () => {
    const deny = { ...pending, policy: { version: 3, decision: "DENY" } };
    for (const [reply, note] of [
      [deny, "DENY: do not do this action."],
      [{ action_id: UNDO }, "no decision known: treat as not allowed"],
      // an undo is never allowed without a person (ADR-020 §2.4): ALLOW is no known decision
      [
        { ...pending, policy: { version: 3, decision: "ALLOW" } },
        "no decision known: treat as not allowed",
      ],
    ] as const) {
      const r = await call(await connect(stub(() => Promise.resolve(reply)).sdk), {
        action_id: ID,
      });
      expect(r.isError).toBeFalsy();
      expect(r.content[1]?.text).toContain(note);
    }
  });

  it("takes the key out of a reply that echoes it", async () => {
    const echo = { ...pending, echo: AGENT };
    const r = await call(await connect(stub(() => Promise.resolve(echo)).sdk), { action_id: ID });
    expect(JSON.stringify(r)).not.toContain(AGENT);
    expect(r.content[0]?.text).toContain("[redacted]");
  });

  it("carries the reason of a not_undoable refusal from the API", async () => {
    const proposed = await createClient({ apiKey: AGENT, baseUrl: url }).actions.propose(
      {
        type: "http.request",
        payload: { method: "POST", url: "https://api.example.com/v1/orders", summary: "order" },
        estimate: { amount_micros: "250000", currency: "USD" },
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      },
      {},
    );
    const client = await connect(createClient({ apiKey: AGENT, baseUrl: url }));
    const r = await call(client, { action_id: proposed.action_id, summary: "wrong price" });
    expect(r.isError).toBe(true);
    expect(json(r)).toMatchObject({
      code: "not_undoable",
      status: 409,
      reason: "execution_not_succeeded",
      outcome_unknown: false,
    });
    // a refusal is no unknown outcome: no line that asks for a repeat
    expect(r.content).toHaveLength(1);
    expect(JSON.stringify(r)).not.toContain(AGENT);
  });

  it("leaves reason out when the problem has none", async () => {
    const e = new LevyrailError({
      status: 409,
      code: "not_undoable",
      retryable: false,
      attempts: 1,
    });
    const f = json(await call(await connect(stub(() => Promise.reject(e)).sdk), { action_id: ID }));
    expect(f.code).toBe("not_undoable");
    expect("reason" in f).toBe(false);
  });

  it("refuses a bad input before anything is sent", async () => {
    const { sdk, calls } = stub(() => Promise.resolve(pending));
    const client = await connect(sdk);
    for (const args of [
      { action_id: "not-a-uuid" },
      { action_id: ID, summary: "two\nlines" },
      { action_id: ID, summary: "a\ttab" },
      { action_id: ID, summary: "line\u2028sep" },
      { action_id: ID, summary: "" },
      { action_id: ID, idempotency_key: "é" },
      { action_id: ID, org_id: ID },
      { action_id: ID, payload: {} },
      {},
    ]) {
      const r = await call(client, args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it("refuses a person's user: key as invalid_request, sending nothing", async () => {
    const before = mock.requests.length;
    const client = await connect(createClient({ apiKey: AGENT, baseUrl: url }));
    const r = await call(client, { action_id: ID, idempotency_key: "user:1:k" });
    expect(r.isError).toBe(true);
    expect(json(r)).toMatchObject({ code: "invalid_request", outcome_unknown: false });
    expect(mock.requests.length).toBe(before);
  });
});

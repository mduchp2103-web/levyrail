// A problem's own members reach the agent: `scope` of a `kill_switch_active`, `limit` and `held` of
// a `wallet_limit_exceeded` (api-spec §4.6, §4.14). `held` stays a decimal string.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createClient, LevyrailError, type LevyrailClient } from "@levyrail/sdk";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { createServer } from "../src/index.js";

const AGENT = mockKey("agent", 1);

interface Result {
  readonly isError?: boolean;
  readonly content: readonly { readonly text: string }[];
}

let mock: MockLevyrail;
let baseUrl: string;
beforeAll(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

const refusing = (e: LevyrailError): LevyrailClient => {
  const real = createClient({ apiKey: AGENT, baseUrl, sleep: () => Promise.resolve() });
  const propose = () => Promise.reject(e);
  return { ...real, actions: { ...real.actions, propose } } as unknown as LevyrailClient;
};
async function failure(e: LevyrailError): Promise<Record<string, unknown>> {
  const server = createServer(refusing(e), { apiKey: AGENT });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), c.connect(b)]);
  const r = (await c.callTool({
    name: "propose_action",
    arguments: {
      type: "x402.payment",
      payload: {},
      estimate: { amount_micros: "1", currency: "USD" },
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    },
  })) as unknown as Result;
  expect(r.isError).toBe(true);
  return JSON.parse(r.content[0]?.text ?? "") as Record<string, unknown>;
}
const refusal = (code: string, status: number, more: object) =>
  new LevyrailError({ status, code, retryable: false, attempts: 1, ...more });

describe("a problem's own members", () => {
  it("passes limit and held of a wallet_limit_exceeded on, held as a string", async () => {
    const e = await failure(
      refusal("wallet_limit_exceeded", 409, { limit: "per_day", held: "100000000000000000001" }),
    );
    expect([e.code, e.limit, e.held, "scope" in e]).toEqual([
      "wallet_limit_exceeded",
      "per_day",
      "100000000000000000001",
      false,
    ]);
  });

  it("passes scope of a kill_switch_active on, and leaves out what the problem did not carry", async () => {
    const e = await failure(refusal("kill_switch_active", 403, { scope: "org" }));
    expect([e.code, e.scope, "limit" in e, "held" in e]).toEqual([
      "kill_switch_active",
      "org",
      false,
      false,
    ]);
  });
});

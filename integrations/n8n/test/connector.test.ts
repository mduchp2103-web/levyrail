// The Levyrail Connector node: each payload it builds goes through the adapter of its type (so a
// field list that drifts from the contract is red), a message's text never reaches the API, and a
// proposal is the same keyed call as the Levyrail node's. Through a stand-in for n8n's execute
// context against the mock API. Not n8n.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IExecuteFunctions, INodeProperties } from "n8n-workflow";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  discordPostMessageAdapter,
  shopifyRefundAdapter,
  slackPostMessageAdapter,
  stripeRefundAdapter,
  teamsPostMessageAdapter,
} from "@levyrail/connectors-verified";
import { CONNECTOR_TYPE_PROVIDER } from "@levyrail/contracts/api";
import { buildNode } from "../scripts/build.js";
import { MockLevyrail, mockKey } from "../../../tests/contract/mock/server.js";
import { CONNECTORS, LevyrailConnector, sha256 } from "../src/index.js";
import { CONNECTOR_FIELDS } from "../src/nodes/LevyrailConnector/types.js";

const AGENT = mockKey("agent", 1);
const TEXT = "Order 4411 shipped — ünïcode ✓ and a secret-looking word: hunter2 \n";

const PARAMS: Record<string, Record<string, unknown>> = {
  "stripe.refund": {
    paymentKind: "payment_intent",
    paymentId: "pi_3Nabc123XYZ",
    refundAmountMicros: "1230000",
    refundCurrency: "EUR",
    stripeReason: "requested_by_customer",
  },
  "shopify.refund_order": {
    shop: "acme-test.myshopify.com",
    orderId: "450789469",
    refundAmountMicros: "4560000",
    refundCurrency: "GBP",
    reason: "damaged in transit",
  },
  "slack.post_message": { channel: "C0123456789", text: TEXT, summary: "Shipping notice" },
  "discord.post_message": {
    guildId: "123456789012345678",
    channelId: "234567890123456789",
    text: TEXT,
    summary: "Shipping notice",
  },
  "teams.post_message": {
    teamId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    channelId: "19:abc123_def-456@thread.tacv2",
    bodyType: "html",
    text: TEXT,
    senderId: "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d",
    summary: "Shipping notice",
  },
};
type Adapter = typeof stripeRefundAdapter;
const HASH = createHash("sha256").update(TEXT, "utf8").digest("hex");
/** What each type sends: the whole payload, so a wrong field, id or currency is red. */
const EXPECTED: Record<string, unknown> = {
  "stripe.refund": {
    payment_intent: "pi_3Nabc123XYZ",
    amount: { amount_micros: "1230000", currency: "EUR" },
    reason: "requested_by_customer",
  },
  "shopify.refund_order": {
    shop: "acme-test.myshopify.com",
    order_id: "450789469",
    amount: { amount_micros: "4560000", currency: "GBP" },
    reason: "damaged in transit",
  },
  "slack.post_message": { channel: "C0123456789", text_sha256: HASH, summary: "Shipping notice" },
  "discord.post_message": {
    guild_id: "123456789012345678",
    channel_id: "234567890123456789",
    text_sha256: HASH,
    summary: "Shipping notice",
  },
  "teams.post_message": {
    team_id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    channel_id: "19:abc123_def-456@thread.tacv2",
    body_type: "html",
    text_sha256: HASH,
    sender_id: "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d",
    summary: "Shipping notice",
  },
};
const ADAPTERS: Record<string, Adapter> = {
  "stripe.refund": stripeRefundAdapter,
  "shopify.refund_order": shopifyRefundAdapter,
  "slack.post_message": slackPostMessageAdapter,
  "discord.post_message": discordPostMessageAdapter,
  "teams.post_message": teamsPostMessageAdapter,
};

const node = new LevyrailConnector();
const byName = new Map<string, INodeProperties>();
for (const p of node.description.properties) if (!byName.has(p.name)) byName.set(p.name, p);

let mock: MockLevyrail;
let baseUrl: string;
let executions = 0;
const expiresAt = () => new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d+Z$/, "Z");

/**
 * A class, as n8n's execute context is: its methods read `this`, so a derived context that loses
 * the prototype chain (a spread, a lost `this`) breaks here as it would in n8n. One params map per item.
 */
class FakeContext {
  constructor(
    private readonly executionId: string,
    private readonly items: readonly Record<string, unknown>[],
  ) {}
  getInputData() {
    return this.items.map(() => ({ json: {} }));
  }
  getExecutionId() {
    return this.executionId;
  }
  evaluateExpression() {
    return 0;
  }
  getNodeParameter(name: string, i: number, fallback?: unknown) {
    const params = this.items[i] ?? {};
    if (Object.hasOwn(params, name)) return params[name];
    return byName.get(name)?.default ?? fallback;
  }
  getCredentials() {
    return Promise.resolve({ baseUrl, apiKey: AGENT });
  }
  continueOnFail() {
    return true;
  }
  getNode() {
    return {
      id: "n2",
      name: "Levyrail Connector",
      type: "levyrailConnector",
      typeVersion: 1,
      position: [0, 0],
      parameters: {},
    };
  }
  logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
}

/** Runs the node on items (one params map each) in one execution; returns each item's output. */
async function runAll(
  items: Record<string, unknown>[],
  o: { executionId?: string } = {},
): Promise<Record<string, unknown>[]> {
  const executionId = o.executionId ?? `exec-${String(++executions)}`;
  const ctx = new FakeContext(executionId, items) as unknown as IExecuteFunctions;
  const out = await node.execute.call(ctx);
  return (out[0] ?? []).map((d) => d.json);
}
async function run(
  params: Record<string, unknown>,
  o: { executionId?: string } = {},
): Promise<Record<string, unknown>> {
  return (await runAll([params], o))[0] ?? {};
}
const withCommon = (type: string, extra: Record<string, unknown> = {}) => ({
  connectorType: type,
  ...PARAMS[type],
  currency: "USD",
  expiresAt: expiresAt(),
  ...extra,
});

beforeAll(async () => {
  mock = new MockLevyrail();
  baseUrl = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

describe("the types and their fields", () => {
  it("offers exactly the types it can build, each a verified type of the contract", () => {
    const options = (byName.get("connectorType")?.options ?? []) as { value: string }[];
    expect(options.map((o) => o.value)).toEqual(CONNECTORS.map((c) => c.value));
    for (const c of CONNECTORS) expect(CONNECTOR_TYPE_PROVIDER[c.value], c.value).toBeDefined();
    expect(Object.keys(PARAMS).sort()).toEqual(CONNECTORS.map((c) => c.value).sort());
  });

  it("every payload it builds is accepted by the adapter of its type", () => {
    for (const c of CONNECTORS) {
      const payload = c.build((n) => PARAMS[c.value]?.[n] ?? "");
      const adapter = ADAPTERS[c.value];
      expect(() => adapter?.prepare(payload as never), c.value).not.toThrow();
    }
  });

  it("asks only for fields that exist and show for its type, and every shown field is used", () => {
    for (const c of CONNECTORS) {
      const asked = new Set<string>();
      c.build((n) => {
        asked.add(n);
        return PARAMS[c.value]?.[n] ?? "";
      });
      const shown = CONNECTOR_FIELDS.filter((f) =>
        (f.displayOptions?.show?.connectorType as string[] | undefined)?.includes(c.value),
      ).map((f) => f.name);
      // `account` is the one optional field every type shows; the rest are all used
      expect([...asked].sort(), c.value).toEqual([...shown].sort());
    }
  });

  it("has no field named like a tenant, keeps the refund amount a string, and does not approve", () => {
    const names = node.description.properties.map((p) => p.name.toLowerCase());
    expect(names.filter((n) => /^(org|client|agent|tenant)/.test(n))).toEqual([]);
    expect(byName.get("refundAmountMicros")?.type).toBe("string");
    expect(names.filter((n) => /approve|decide|kill/.test(n))).toEqual([]);
  });
});

describe("the payload follows the fields", () => {
  const build = (type: string, over: Record<string, unknown>) => {
    const c = CONNECTORS.find((x) => x.value === type);
    const params = { ...PARAMS[type], ...over };
    return c?.build((n) => params[n] ?? "");
  };
  it("a charge is sent as `charge` and a payment intent as `payment_intent`, never both", () => {
    const charge = build("stripe.refund", { paymentKind: "charge", paymentId: "ch_3Nabc123XYZ" });
    expect(charge).toMatchObject({ charge: "ch_3Nabc123XYZ" });
    expect(charge).not.toHaveProperty("payment_intent");
    expect(() => stripeRefundAdapter.prepare(charge as never)).not.toThrow();
    const intent = build("stripe.refund", {});
    expect(intent).toMatchObject({ payment_intent: "pi_3Nabc123XYZ" });
    expect(intent).not.toHaveProperty("charge");
  });
  it("an account is sent only when one is given", () => {
    const uuid = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
    for (const type of Object.keys(PARAMS)) {
      expect(build(type, { account: uuid }), type).toMatchObject({ account: uuid });
      expect(build(type, {}), type).not.toHaveProperty("account");
    }
  });
});

describe("proposing", () => {
  it("sends the type, the typed payload and a declared estimate of 0, and the text never leaves", async () => {
    for (const c of CONNECTORS) {
      const before = mock.requests.length;
      const reply = await run(withCommon(c.value));
      expect(reply.action_id, `${c.value} ${JSON.stringify(reply)}`).toBeTypeOf("string");
      const req = mock.requests
        .slice(before)
        .find((r) => r.method === "POST" && r.path === "/v1/actions");
      const body = req?.body as {
        type: string;
        payload: Record<string, unknown>;
        estimate: unknown;
      };
      expect(body.type).toBe(c.value);
      expect(body.estimate).toEqual({ amount_micros: "0", currency: "USD" });
      const sent = JSON.stringify(req?.body);
      expect(sent).not.toContain("ünïcode");
      expect(sent).not.toContain("hunter2");
      expect(body.payload, c.value).toEqual(EXPECTED[c.value]);
    }
  });

  it("hashes the UTF-8 bytes with no normalisation and no trimming", () => {
    expect(sha256(" a ")).not.toBe(sha256("a"));
    expect(sha256("\u00e9")).not.toBe(sha256("e\u0301")); // precomposed vs combining: two texts
    expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("the same item in the same execution is one action; another execution is another", async () => {
    const params = withCommon("slack.post_message");
    const a = await run(params, { executionId: "same" });
    const b = await run(params, { executionId: "same" });
    const c = await run(params, { executionId: "other" });
    expect(b.action_id).toBe(a.action_id);
    expect(c.action_id).not.toBe(a.action_id);
  });

  it("two items of one execution are two actions, each with its own payload", async () => {
    const [a, b] = await runAll(
      [
        withCommon("slack.post_message"),
        withCommon("slack.post_message", { text: "another text", summary: "Second" }),
      ],
      { executionId: "two-items" },
    );
    expect(a?.action_id).toBeTypeOf("string");
    expect(b?.action_id).toBeTypeOf("string");
    expect(a?.action_id).not.toBe(b?.action_id);
    const posts = mock.requests.filter((r) => r.method === "POST" && r.path === "/v1/actions");
    const last = posts
      .slice(-2)
      .map((r) => (r.body as { payload: { summary: string } }).payload.summary);
    expect(last).toEqual(["Shipping notice", "Second"]);
  });

  it("the same execution with another text is another action, not a conflict", async () => {
    const a = await run(withCommon("slack.post_message"), { executionId: "changed" });
    const b = await run(withCommon("slack.post_message", { text: "changed text" }), {
      executionId: "changed",
    });
    expect(b.error).toBeUndefined();
    expect(b.action_id).not.toBe(a.action_id);
  });

  it("tells the user what the Slack hash needs: the stored form, and a guessable text", () => {
    const d = String(byName.get("text")?.description);
    expect(d).toContain("&amp;");
    expect(d).toMatch(/guess/i);
    expect(String(byName.get("paymentId")?.description)).toMatch(/py_/);
  });

  it("refuses an empty text, a numeric amount and a bad payload before sending anything", async () => {
    const before = mock.requests.length;
    const cases: Record<string, unknown>[] = [
      withCommon("slack.post_message", { text: "  " }),
      withCommon("stripe.refund", { refundAmountMicros: 250000 }),
      withCommon("stripe.refund", { paymentKind: "refund" }),
      withCommon("shopify.refund_order", { orderId: "" }),
      { ...withCommon("slack.post_message"), connectorType: "http.request" },
    ];
    for (const p of cases) {
      const out = (await run(p)) as { error?: { code: string; outcome_unknown: boolean } };
      expect(out.error?.code, JSON.stringify(p)).toBe("invalid_parameter");
      expect(out.error?.outcome_unknown).toBe(false);
    }
    expect(mock.requests.length).toBe(before);
  });

  it("an adapter refusal comes back as the API's error, not as an action", async () => {
    const out = (await run(withCommon("slack.post_message", { channel: "not-a-channel" }))) as {
      error?: { code: string; status: number };
    };
    expect(out.error?.status).toBe(422);
  });
});

describe("the built file", () => {
  it("loads with require as n8n loads it, and exports the class named by the file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "levyrail-n8n-connector-"));
    try {
      await buildNode(join(dir, "dist"));
      const file = join(dir, "dist/nodes/LevyrailConnector/LevyrailConnector.node.js");
      const mod = createRequire(join(dir, "index.js"))(file) as Record<string, unknown>;
      const built = new (mod.LevyrailConnector as new () => { description: { name: string } })();
      expect(built.description.name).toBe("levyrailConnector");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

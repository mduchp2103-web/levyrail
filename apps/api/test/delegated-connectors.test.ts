// F1 (docs/debut/f1-connectors-spec.md §5, §6, §8.4): the connector action types at the API.
// Propose plans the one `connector_read` (nothing for Gmail), holds nothing for a refund, and
// refuses a Shopify payload whose shop is not the org's connected account. The receipt shows a
// connector read by the closed keys of the contract only.
// PGlite, all migrations. Tenants A and B, two sites each, one budget each (USD).
import { ActionReceiptV1 } from "@levyrail/contracts/api";
import {
  actions,
  budgets,
  connectConnectorAccount,
  costReservations,
  revokeConnectorAccount,
  sealConnectorSecret,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verificationItem } from "../src/receipt-json.js";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
  for (const o of [t.A, t.B])
    await t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: 10_000_000n });
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const HASH = "a".repeat(64);
const SHOP_A = "acme-store.myshopify.com";
const SHOP_B = "other-store.myshopify.com";
const PAYLOADS: Record<string, Record<string, unknown>> = {
  "stripe.refund": {
    payment_intent: "pi_3Abc",
    amount: { amount_micros: "500000000", currency: "USD" },
    reason: "requested_by_customer",
  },
  "shopify.refund_order": {
    shop: SHOP_A,
    order_id: "450789469",
    amount: { amount_micros: "25500000", currency: "EUR" },
    reason: "Customer returned the item",
  },
  "notion.update_page": {
    page_id: "59833787-2cf9-4fdf-8782-e53db20768a5",
    properties: { Status: "Done" },
  },
  "gmail.send_message": { to: ["ana@example.com"], subject: "Your invoice", body_sha256: HASH },
};
const propose = async (o: Org, type: string, idem: string, over: Record<string, unknown> = {}) =>
  call(
    t.app,
    "POST",
    "/v1/actions",
    await t.agentKey(o),
    {
      type,
      payload: { ...PAYLOADS[type], ...over },
      estimate: { amount_micros: "0", currency: "USD" },
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    },
    idem,
  );
const rows = (o: Org) => t.db.select().from(actions).where(eq(actions.orgId, o.org));
const connectShop = (o: Org, host: string) => {
  const id = crypto.randomUUID();
  const binding = { orgId: o.org, accountId: id, provider: "shopify" as const, host };
  return connectConnectorAccount(t.db, o.org, {
    id,
    userId: o.user,
    provider: "shopify",
    label: "Shop",
    host,
    sealed: sealConnectorSecret({ id: "k1", key: Buffer.alloc(32, 7) }, binding, "shpat_read"),
  });
};

describe("proposing a connector action", () => {
  it("plans the one connector_read for the read-back types and nothing for Gmail", async () => {
    for (const [type, plan] of [
      ["stripe.refund", ["connector_read"]],
      ["shopify.refund_order", ["connector_read"]],
      ["notion.update_page", ["connector_read"]],
      ["gmail.send_message", []],
    ] as const) {
      const r = await propose(t.A, type, `k-${type}`);
      expect(r.status, type).toBe(201);
      const id = (await json(r)).action_id as string;
      const [a] = await t.db.select().from(actions).where(eq(actions.id, id));
      expect(a?.plannedChecks, type).toEqual(plan);
      expect(a?.executionMode).toBe("delegated");
    }
    expect(await rows(t.B)).toEqual([]);
  });

  it("a 500 USD refund holds nothing on the Levyrail budget (spec §2a)", async () => {
    expect((await propose(t.A, "stripe.refund", "k1")).status).toBe(201);
    const holds = await t.db
      .select()
      .from(costReservations)
      .where(eq(costReservations.orgId, t.A.org));
    expect(holds.reduce((n, h) => n + h.amountMicros, 0n)).toBe(0n);
  });

  it("refuses an invalid payload with 422 and stores nothing", async () => {
    const r = await propose(t.A, "stripe.refund", "k1", { charge: "ch_1" }); // both parents
    expect(r.status).toBe(422);
    expect((await json(r)).code).toBe("invalid_payload");
    expect(await rows(t.A)).toEqual([]);
  });

  it("refuses a Shopify shop that is not the org's connected account, per org", async () => {
    await connectShop(t.A, SHOP_A);
    await connectShop(t.B, SHOP_B);
    // A names B's shop: refused, nothing stored. B names its own: accepted.
    const bad = await propose(t.A, "shopify.refund_order", "k1", { shop: SHOP_B });
    expect(bad.status).toBe(422);
    const problem = await json(bad);
    expect(problem.code).toBe("invalid_payload");
    expect(problem.detail).toBe("account_mismatch");
    expect(await rows(t.A)).toEqual([]);
    expect((await propose(t.B, "shopify.refund_order", "k1", { shop: SHOP_B })).status).toBe(201);
    expect((await propose(t.B, "shopify.refund_order", "k2", { shop: SHOP_A })).status).toBe(422);
    expect((await propose(t.A, "shopify.refund_order", "k2")).status).toBe(201);
    expect(await rows(t.A)).toHaveLength(1);
    expect(await rows(t.B)).toHaveLength(1);
  });

  it("with no live account any shop is accepted: nothing can be sent to it", async () => {
    expect((await propose(t.A, "shopify.refund_order", "k1", { shop: SHOP_B })).status).toBe(201);
    const account = await connectShop(t.A, SHOP_A);
    expect((await propose(t.A, "shopify.refund_order", "k2", { shop: SHOP_B })).status).toBe(422);
    await revokeConnectorAccount(t.db, t.A.org, { userId: t.A.user, accountId: account.id });
    expect((await propose(t.A, "shopify.refund_order", "k3", { shop: SHOP_B })).status).toBe(201);
  });
});

describe("a connector read in the receipt", () => {
  const Result = ActionReceiptV1.shape.verification.shape.results.element;
  const at = "2026-12-05T10:00:00.000Z";
  const stored = {
    fetched_at: at,
    provider: "stripe",
    verdict: "pass",
    object_id: "re_3Abc",
    object_status: "succeeded",
    amount_minor: "50000",
    currency: "USD",
    created_at: "2026-12-05T09:59:00.000Z",
    failed: null,
    matched_by: "reported",
    error: null,
  };
  const item = (result: string, evidence: unknown) =>
    verificationItem(
      { id: crypto.randomUUID(), check: "connector_read", result, evidence, addressClass: null },
      at,
    );

  it("a pass shows ids, status, amount and times, valid against the contract", () => {
    const [x] = item("pass", stored);
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toEqual({
      ...stored,
      last_edited_time: null,
      posted_at: null,
      properties_checked: null,
    });
  });

  it("a reused object is a mismatch, an unreadable account an unknown", () => {
    const [reused] = item("fail", { ...stored, verdict: "mismatch", failed: "object_reused" });
    expect(Result.safeParse(reused).success).toBe(true);
    expect(reused?.evidence).toMatchObject({ verdict: "mismatch", failed: "object_reused" });
    const none = { provider: "shopify", verdict: "unknown", error: "no_credential" };
    const [unknown] = item("unknown", { fetched_at: at, ...none });
    expect(Result.safeParse(unknown).success).toBe(true);
    expect(unknown?.evidence).toMatchObject({ ...none, object_id: null, amount_minor: null });
  });

  it("never copies a stored key or value the contract does not know", () => {
    const [x] = item("unknown", {
      fetched_at: at,
      provider: "notion",
      verdict: "unknown",
      error: "a new code",
      failed: null,
      object_id: "has a space",
      customer_name: "Ana",
      text: "hello",
      amount_minor: "12.5",
    });
    expect(Result.safeParse(x).success).toBe(true);
    expect(x?.evidence).toMatchObject({
      error: "unrecognised",
      object_id: null,
      amount_minor: null,
    });
    expect(JSON.stringify(x)).not.toMatch(/Ana|hello|12\.5|has a space|a new code/);
    // A row that names no provider of the contract has no typed evidence at all.
    expect(item("pass", { ...stored, provider: "gmail" })).toEqual([]);
  });
});

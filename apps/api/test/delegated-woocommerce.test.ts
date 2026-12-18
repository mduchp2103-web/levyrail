// `woocommerce.refund_order` and `woocommerce.create_product` are in the API's registry (ADR-011c):
// a proposal is no longer refused as an unknown action type, plans the one `connector_read`, and is
// delegated. Their payload is checked by their adapters, so a bad one is `422 invalid_payload`.
// PGlite, all migrations. Tenants A and B, two sites each, one budget each (USD).
import { actions, budgets, costReservations } from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
const PAYLOADS: Record<string, Record<string, unknown>> = {
  "woocommerce.refund_order": {
    store: "shop.example.com",
    order_id: "727",
    amount: { amount_micros: "25500000", currency: "EUR" },
    reason: "Customer returned the item",
  },
  "woocommerce.create_product": {
    store: "shop.example.com",
    slug: "blue-mug",
    name: "Blue Mug",
    status: "draft",
  },
};
const TYPES = Object.keys(PAYLOADS);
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

describe("proposing a WooCommerce refund or product", () => {
  it("is accepted, delegated, and plans the one connector_read, per org", async () => {
    for (const type of TYPES) {
      const r = await propose(t.A, type, `a-${type}`);
      expect(r.status, type).toBe(201);
      const [a] = await t.db
        .select()
        .from(actions)
        .where(eq(actions.id, (await json(r)).action_id as string));
      expect(a?.type).toBe(type);
      expect(a?.executionMode).toBe("delegated");
      expect(a?.plannedChecks).toEqual(["connector_read"]);
      expect(a?.orgId).toBe(t.A.org);
    }
    expect(await rows(t.A)).toHaveLength(2);
    // The refund's money is a payload field, never the cost: nothing is held for it (rule 7).
    const held = await t.db
      .select()
      .from(costReservations)
      .where(eq(costReservations.orgId, t.A.org));
    expect(held.every((h) => h.amountMicros === 0n)).toBe(true);
    expect(await rows(t.B)).toEqual([]);
    for (const type of TYPES)
      expect((await propose(t.B, type, `b-${type}`)).status, type).toBe(201);
    expect(await rows(t.B)).toHaveLength(2);
    expect(await rows(t.A)).toHaveLength(2);
  });

  it("a bad payload is 422 invalid_payload and stores nothing", async () => {
    for (const [type, over] of [
      ["woocommerce.refund_order", { store: "https://shop.example.com" }],
      ["woocommerce.refund_order", { amount: { amount_micros: "-1", currency: "EUR" } }],
      ["woocommerce.create_product", { name: " Blue Mug" }],
      ["woocommerce.create_product", { status: "archived" }],
    ] as const) {
      const r = await propose(t.A, type, `bad-${type}-${Object.keys(over).join()}`, over);
      expect(r.status, type).toBe(422);
      expect((await json(r)).code).toBe("invalid_payload");
    }
    expect(await rows(t.A)).toEqual([]);
  });

  it("a type that no adapter has is still refused as unknown", async () => {
    const r = await call(
      t.app,
      "POST",
      "/v1/actions",
      await t.agentKey(t.A),
      {
        type: "woocommerce.delete_product",
        payload: PAYLOADS["woocommerce.create_product"],
        estimate: { amount_micros: "0", currency: "USD" },
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      "unknown-1",
    );
    expect(r.status).toBe(422);
    expect((await json(r)).code).toBe("unknown_action_type");
  });
});

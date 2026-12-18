// The mock API's registry holds `woocommerce.refund_order` and `woocommerce.create_product` as the
// real API's does (ADR-011c): a client tested against the mock sees the same `201` for a valid
// proposal and the same `422 invalid_payload` for a bad one, not `422 unknown_action_type`.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockLevyrail, mockKey } from "./mock/server.js";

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

let mock: MockLevyrail;
let url: string;
let n = 0;
beforeAll(async () => {
  mock = new MockLevyrail();
  url = await mock.start();
});
afterAll(async () => {
  await mock.stop();
});

const propose = async (type: string, payload: unknown, agent = 1) => {
  const res = await fetch(`${url}/v1/actions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${mockKey("agent", agent)}`,
      "Content-Type": "application/json",
      "Idempotency-Key": `"woo-${String((n += 1))}"`,
    },
    body: JSON.stringify({
      type,
      payload,
      estimate: { amount_micros: "0", currency: "USD" },
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

describe("the mock API, WooCommerce", () => {
  it("accepts a valid proposal of each type, for each agent", async () => {
    for (const [type, payload] of Object.entries(PAYLOADS))
      for (const agent of [1, 2]) expect((await propose(type, payload, agent)).status).toBe(201);
  });

  it("refuses a bad payload as invalid_payload, and a type with no adapter as unknown_action_type", async () => {
    const bad = await propose("woocommerce.create_product", {
      ...PAYLOADS["woocommerce.create_product"],
      status: "archived",
    });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe("invalid_payload");
    const unknown = await propose(
      "woocommerce.delete_product",
      PAYLOADS["woocommerce.create_product"],
    );
    expect(unknown.status).toBe(422);
    expect(unknown.body.code).toBe("unknown_action_type");
  });
});

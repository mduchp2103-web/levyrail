// docs/debut/f1-connectors-spec.md §2, §2a, §4a, §5, §8: `shopify.refund_order`. Pure, like
// `stripe.refund`; the host that receives the customer's read token comes from the connected
// account, never from the payload.
import {
  AdapterPayloadError,
  SnapshotError,
  actionSnapshot,
  canonicalPayload,
  createRegistry,
} from "@levyrail/actions-core";
import { describe, expect, it } from "vitest";
import {
  CONNECTOR_READ_PORT,
  SHOPIFY_REFUND_ERROR_CODES,
  judgeShopifyRefund,
  shopifyRefundAdapter as adapter,
  stripeRefundAdapter,
} from "../src/index.js";
import { type FakeShopifyRefund, fakeShopify } from "./support/fake-shopify.js";

const never = (): never => {
  throw new Error("expected a value");
};
const omit = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const SHOP = "acme-store.myshopify.com";
const ok = {
  shop: SHOP,
  order_id: "450789469",
  amount: { amount_micros: "25500000", currency: "EUR" },
  reason: "Customer returned the item",
};
const prepare = (payload: unknown) => adapter.prepare(canonicalPayload(payload));
const refused = (payload: unknown): string => {
  try {
    prepare(payload);
  } catch (e) {
    if (e instanceof AdapterPayloadError) return `${e.code} ${e.path}`;
    throw e;
  }
  throw new Error("expected a refusal, but the payload was accepted");
};

describe("shopify.refund_order prepare", () => {
  it("accepts the payload and names schema, target and host (the shop)", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.shopify_refund.v1",
      payload: ok,
      target: { host: SHOP, url: `https://${SHOP}/admin/api/orders/450789469/refunds` },
    });
    const acct = "11111111-1111-4111-8111-111111111111";
    expect(prepare({ ...ok, account: acct }).payload).toMatchObject({ account: acct });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, extra: 1 })).toBe("unknown_field $.extra");
    expect(refused(omit(ok, "shop"))).toBe("missing_field $.shop");
    expect(refused(omit(ok, "order_id"))).toBe("missing_field $.order_id");
    expect(refused(omit(ok, "amount"))).toBe("missing_field $.amount");
    expect(refused(omit(ok, "reason"))).toBe("missing_field $.reason");
    expect(refused({ ...ok, account: "acct_1" })).toBe("invalid_account $.account");
    expect(refused({ ...ok, amount: { ...ok.amount, fee: "1" } })).toBe(
      "unknown_field $.amount.fee",
    );
  });

  it("the shop is exactly <name>.myshopify.com: no scheme, port, path, case or look-alike host", () => {
    for (const bad of [
      "acme.com",
      "evil.example.com",
      `${SHOP}.evil.com`,
      `evil.com/${SHOP}`,
      `https://${SHOP}`,
      `${SHOP}:8443`,
      `${SHOP}/`,
      "ACME.myshopify.com",
      "-acme.myshopify.com",
      ".myshopify.com",
      "acme store.myshopify.com",
      "acme@evil.com.myshopify.com",
      "",
      7,
    ])
      expect(refused({ ...ok, shop: bad }), String(bad)).toBe("invalid_shop $.shop");
  });

  it("the order id is plain digits", () => {
    for (const bad of ["0", "012", "12a", "12 3", "-1", "1".repeat(21), "", 450789469])
      expect(refused({ ...ok, order_id: bad }), String(bad)).toBe("invalid_order $.order_id");
  });

  it("the reason is readable text of at most 200 characters", () => {
    expect(prepare({ ...ok, reason: "é".repeat(200) })).toBeDefined();
    for (const bad of ["", "   ", "x".repeat(201), "line\u0000break", 5])
      expect(refused({ ...ok, reason: bad }), String(bad)).toBe("invalid_reason $.reason");
  });

  it("money: a positive whole minor unit of a known currency, never rounded", () => {
    for (const bad of ["0", "-1", "1.5", "01", "", 25500000])
      expect(refused({ ...ok, amount: { amount_micros: bad, currency: "EUR" } })).toBe(
        "invalid_amount $.amount.amount_micros",
      );
    expect(refused({ ...ok, amount: { amount_micros: "25505000", currency: "EUR" } })).toBe(
      "invalid_amount $.amount.amount_micros",
    );
    expect(refused({ ...ok, amount: { amount_micros: "1000000", currency: "XXX" } })).toBe(
      "invalid_currency $.amount.currency",
    );
  });

  it("every code it can raise is in the published closed list", () => {
    expect([...SHOPIFY_REFUND_ERROR_CODES].sort()).toEqual(
      [
        "invalid_account",
        "invalid_amount",
        "invalid_currency",
        "invalid_order",
        "invalid_reason",
        "invalid_shop",
        "missing_field",
        "unknown_field",
      ].sort(),
    );
  });
});

describe("shopify.refund_order estimate (spec §2a)", () => {
  const known = (amount_micros: string) =>
    ({ state: "known", amount_micros, currency: "EUR", basis: "customer_estimate" }) as const;
  it("is the agent's declared cost of the call and must be 0; the refund is never the hold", () => {
    expect(adapter.estimate(prepare(ok), known("0"))).toEqual(known("0"));
    try {
      adapter.estimate(prepare(ok), known("25500000"));
      throw new Error("expected invalid_estimate");
    } catch (e) {
      expect((e as SnapshotError).code).toBe("invalid_estimate");
    }
    try {
      adapter.estimate(prepare(ok), null);
      throw new Error("expected estimate_required");
    } catch (e) {
      expect((e as SnapshotError).code).toBe("estimate_required");
    }
  });
});

const snap = (payload: unknown = ok) => {
  const p = prepare(payload);
  return actionSnapshot({
    action_type: "shopify.refund_order",
    execution_mode: "delegated",
    org_id: "org-a",
    agent_id: "agent-a",
    payload_schema: p.payload_schema,
    payload: p.payload,
    target: p.target,
    estimate: { state: "known", amount_micros: "0", currency: "EUR", basis: "customer_estimate" },
    expires_at: "2026-12-06T00:00:00Z",
  }).snapshot;
};

describe("shopify.refund_order verification plan and registry", () => {
  it("the plan names the order, the shop (for the port to check against the account) and the minor amount", () => {
    expect(adapter.verification_plan(snap())).toEqual([
      {
        check: "connector_read",
        params: {
          provider: "shopify",
          shop: SHOP,
          order: { id: "450789469" },
          amount_minor: "2550",
          currency: "EUR",
        },
      },
    ]);
    expect(adapter.verification_plan({ ...snap(), payload_schema: "levyrail.custom.v1" })).toEqual(
      [],
    );
  });

  it("registers next to stripe.refund as a delegated-only adapter", () => {
    const reg = createRegistry([stripeRefundAdapter, adapter]);
    expect(reg.resolve("shopify.refund_order", "delegated")).toBe(adapter);
    expect(reg.resolve("shopify.refund_order", "managed")).toEqual({
      refused: "execution_mode_not_allowed",
    });
    expect(adapter.capabilities).toEqual({
      execute: false,
      observe: true,
      verify: true,
      report_cost: false,
    });
  });
});

const T0 = "2026-12-05T10:00:00.000Z";
const AFTER = "2026-12-05T10:00:30.000Z";
const REFUND: FakeShopifyRefund = {
  id: "9001",
  order_id: "450789469",
  amount: "2550",
  currency: "EUR",
  status: "success",
  created_at: AFTER,
};

describe("what a read proves (spec §4a)", () => {
  const plan = () => (adapter.verification_plan(snap())[0] ?? never()).params;
  const read = async (
    f: ReturnType<typeof fakeShopify>,
    reported: string | null = "9001",
    issued = T0,
  ) =>
    judgeShopifyRefund(
      plan(),
      await f.port({ token_issued_at: issued, reported_object_id: reported })({
        provider: "shopify",
        operation: "refunds_for_order",
        params: plan() as never,
        action_id: "a1",
      }),
    );

  it("passes for the refund the agent named: this order, amount, currency, made after the token", async () => {
    const f = fakeShopify(SHOP, [REFUND]);
    const r = await read(f);
    expect(r.result).toBe("pass");
    expect(r.evidence).toMatchObject({
      provider: "shopify",
      verdict: "pass",
      object_id: "9001",
      amount_minor: "2550",
      currency: "EUR",
      matched_by: "reported",
      error: null,
    });
    expect(f.calls).toEqual([
      { method: "GET", host: SHOP, path: "/admin/api/orders/450789469/refunds.json" },
    ]);
  });

  it("never VERIFIED: an older refund, wrong amount, wrong currency, a failed or errored refund", async () => {
    const cases: [Partial<FakeShopifyRefund>, string][] = [
      [{ created_at: "2026-12-05T09:00:00.000Z" }, "object_older_than_token"],
      [{ amount: "2549" }, "amount"],
      [{ amount: "0" }, "amount"],
      [{ currency: "USD" }, "currency"],
      [{ status: "failure" }, "status"],
      [{ status: "error" }, "status"],
    ];
    for (const [patch, failed] of cases) {
      const r = await read(fakeShopify(SHOP, [{ ...REFUND, ...patch }]));
      expect(r.result, failed).toBe("fail");
      expect(r.evidence).toMatchObject({ verdict: "mismatch", failed, error: null });
    }
  });

  it("pending is unknown; a reported id that is not a refund of this order says why", async () => {
    expect((await read(fakeShopify(SHOP, [{ ...REFUND, status: "pending" }]))).result).toBe(
      "unknown",
    );
    const other = await read(fakeShopify(SHOP, [{ ...REFUND, order_id: "999" }]));
    expect(other.result).toBe("unknown");
    expect(other.evidence).toMatchObject({ error: "reported_not_in_payment" });
    // A port that answers another order's refund under this order's list is caught.
    const f = fakeShopify(SHOP, [REFUND]);
    const ok1 = await f.port({ token_issued_at: T0, reported_object_id: "9001" })({
      provider: "shopify",
      operation: "refunds_for_order",
      params: plan() as never,
      action_id: "a1",
    });
    const lying =
      ok1.result === "ok"
        ? { ...ok1, objects: ok1.objects.map((o) => ({ ...o, order_id: "999" })) }
        : ok1;
    const w = judgeShopifyRefund(plan(), lying);
    expect(w.result).toBe("fail");
    expect(w.evidence).toMatchObject({ failed: "wrong_parent" });
  });

  // Codex round 2 (#771): Shopify stamps whole seconds too; the token's own second proves nothing.
  it("a refund stamped in the same second as the token is unknown, never a pass", async () => {
    const same = await read(fakeShopify(SHOP, [{ ...REFUND, created_at: "2026-12-05T10:00:00Z" }]));
    expect(same.result).toBe("unknown");
    expect(same.evidence).toMatchObject({ verdict: "unknown", error: "same_second_as_token" });
    const search = await read(fakeShopify(SHOP, [{ ...REFUND, created_at: T0 }]), null);
    expect(search.result).toBe("unknown");
    expect(search.evidence).toMatchObject({ error: "same_second_as_token" });
    expect(
      (await read(fakeShopify(SHOP, [{ ...REFUND, created_at: "2026-12-05T10:00:01Z" }]))).result,
    ).toBe("pass");
  });

  it("no answer is unknown, never a fail: no credential, provider down, a cut list", async () => {
    for (const [mode, error] of [
      ["no_credential", "no_credential"],
      ["unavailable", "provider_unavailable"],
      ["truncated", "list_truncated"],
    ] as const) {
      const f = fakeShopify(SHOP, [REFUND]);
      f.state.mode = mode;
      const r = await read(f);
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error });
    }
  });

  it("with no reported id: one matching refund after the token passes (matched_by search); none or two do not", async () => {
    const found = await read(fakeShopify(SHOP, [REFUND]), null);
    expect(found.result).toBe("pass");
    expect(found.evidence).toMatchObject({ matched_by: "search", object_id: "9001" });
    const old = await read(
      fakeShopify(SHOP, [{ ...REFUND, created_at: "2026-12-05T09:59:00.000Z" }]),
      null,
    );
    expect(old.result).toBe("unknown");
    const two = await read(
      fakeShopify(SHOP, [
        REFUND,
        { ...REFUND, id: "9002", created_at: "2026-12-05T10:00:40.000Z" },
      ]),
      null,
    );
    expect(two.result).toBe("unknown");
    expect(two.evidence).toMatchObject({ error: "ambiguous" });
  });

  it("the customer's token goes only to the account's host: another shop in the payload gets no request", async () => {
    const f = fakeShopify("other-store.myshopify.com", [REFUND]);
    const r = await read(f);
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "account_mismatch" });
    expect(f.calls).toEqual([]);
  });
});

describe("observe_result (leaving UNKNOWN)", () => {
  const ctx = (ports: Record<string, unknown>) => ({
    org_id: "org-a",
    action_id: "a1",
    snapshot: snap(),
    credential_ref: null,
    ports,
  });
  const observe = async (c: Parameters<NonNullable<typeof adapter.observe_result>>[0]) =>
    (await adapter.observe_result?.(c)) ?? never();

  it("present on a pass, not_seen on a mismatch, inconclusive without a port or an answer", async () => {
    const f = fakeShopify(SHOP, [REFUND]);
    const present = await observe(
      ctx({
        [CONNECTOR_READ_PORT]: f.port({ token_issued_at: T0, reported_object_id: "9001" }),
      }),
    );
    expect(present).toMatchObject({ kind: "present", external_action_id: "9001" });
    const old = fakeShopify(SHOP, [{ ...REFUND, created_at: "2026-12-05T09:00:00.000Z" }]);
    expect(
      (
        await observe(
          ctx({
            [CONNECTOR_READ_PORT]: old.port({ token_issued_at: T0, reported_object_id: "9001" }),
          }),
        )
      ).kind,
    ).toBe("not_seen");
    expect(await observe(ctx({}))).toEqual({ kind: "inconclusive", code: "no_port" });
    const down = fakeShopify(SHOP, [REFUND]);
    down.state.mode = "unavailable";
    expect(
      await observe(
        ctx({
          [CONNECTOR_READ_PORT]: down.port({ token_issued_at: T0, reported_object_id: "9001" }),
        }),
      ),
    ).toEqual({ kind: "inconclusive", code: "provider_unavailable" });
  });
});

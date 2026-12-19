// docs/connectors/woocommerce.md §1 to §4, §9: `woocommerce.refund_order`. Pure, like
// `shopify.refund_order`; the store that receives the customer's read key comes from the connected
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
  CONNECTOR_READ_ERRORS,
  CONNECTOR_READ_PORT,
  WOOCOMMERCE_REFUND_ORDER_ERROR_CODES,
  judgeWooRefund,
  shopifyRefundAdapter,
  woocommerceRefundOrderAdapter as adapter,
} from "../src/index.js";
import { type FakeWooRefund, fakeWooCommerce } from "./support/fake-woocommerce.js";

const never = (): never => {
  throw new Error("expected a value");
};
const omit = (o: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const STORE = "shop.example.com";
const ok = {
  store: STORE,
  order_id: "727",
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

describe("woocommerce.refund_order prepare", () => {
  it("accepts the payload and names schema, target and host (the store)", () => {
    expect(prepare(ok)).toEqual({
      payload_schema: "levyrail.woocommerce_refund_order.v1",
      payload: ok,
      target: { host: STORE, url: `https://${STORE}/wp-json/wc/v3/orders/727/refunds` },
    });
    const acct = "11111111-1111-4111-8111-111111111111";
    expect(prepare({ ...ok, account: acct }).payload).toMatchObject({ account: acct });
  });

  it("refuses with a code of the closed list, at the path", () => {
    expect(refused({ ...ok, extra: 1 })).toBe("unknown_field $.extra");
    expect(refused(omit(ok, "store"))).toBe("missing_field $.store");
    expect(refused(omit(ok, "order_id"))).toBe("missing_field $.order_id");
    expect(refused(omit(ok, "amount"))).toBe("missing_field $.amount");
    expect(refused(omit(ok, "reason"))).toBe("missing_field $.reason");
    expect(refused({ ...ok, amount: omit(ok.amount, "currency") })).toBe(
      "missing_field $.amount.currency",
    );
    expect(refused({ ...ok, account: "acct_1" })).toBe("invalid_account $.account");
    expect(refused({ ...ok, amount: { ...ok.amount, fee: "1" } })).toBe(
      "unknown_field $.amount.fee",
    );
    expect(refused({ ...ok, amount: "25.50" })).toBe("invalid_amount $.amount");
  });

  it("the store is a lower-case host: no scheme, port, path, user info, IP literal or long name", () => {
    for (const bad of [
      `https://${STORE}`,
      `${STORE}:8443`,
      `${STORE}/wp-json`,
      `me@${STORE}`,
      "10.0.0.1",
      "Shop.Example.com",
      "bücher.example",
      "localhost",
      `${"a".repeat(64)}.com`,
      "",
      7,
    ])
      expect(refused({ ...ok, store: bad }), String(bad)).toBe("invalid_store $.store");
  });

  it("the order id is plain digits", () => {
    for (const bad of ["0", "012", "12a", "12 3", "-1", "1".repeat(21), "", 727])
      expect(refused({ ...ok, order_id: bad }), String(bad)).toBe("invalid_order $.order_id");
  });

  it("the reason is readable text of at most 200 characters", () => {
    expect(prepare({ ...ok, reason: "é".repeat(200) })).toBeDefined();
    for (const bad of ["", "   ", "x".repeat(201), "line\u0000break", "a\u2028b", "a\u2029b", 5])
      expect(refused({ ...ok, reason: bad }), String(bad)).toBe("invalid_reason $.reason");
  });

  it("money: a positive whole minor unit of a known currency, within int64, never rounded", () => {
    for (const bad of ["0", "-1", "1.5", "01", "", "9223372036854775808", 25500000])
      expect(refused({ ...ok, amount: { amount_micros: bad, currency: "EUR" } })).toBe(
        "invalid_amount $.amount.amount_micros",
      );
    expect(refused({ ...ok, amount: { amount_micros: "25505000", currency: "EUR" } })).toBe(
      "invalid_amount $.amount.amount_micros",
    );
    expect(refused({ ...ok, amount: { amount_micros: "1000000", currency: "XXX" } })).toBe(
      "invalid_currency $.amount.currency",
    );
    expect(prepare({ ...ok, amount: { amount_micros: "1000000", currency: "JPY" } })).toBeDefined();
  });

  it("every code it can raise is in the published closed list", () => {
    expect([...WOOCOMMERCE_REFUND_ORDER_ERROR_CODES].sort()).toEqual(
      [
        "invalid_account",
        "invalid_amount",
        "invalid_currency",
        "invalid_order",
        "invalid_reason",
        "invalid_store",
        "missing_field",
        "unknown_field",
      ].sort(),
    );
  });
});

describe("woocommerce.refund_order estimate (spec §2)", () => {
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
    action_type: "woocommerce.refund_order",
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

describe("woocommerce.refund_order verification plan and registry", () => {
  it("the plan names the store (for the port to check against the account), the order and the micros", () => {
    expect(adapter.verification_plan(snap())).toEqual([
      {
        check: "connector_read",
        params: {
          provider: "woocommerce",
          store: STORE,
          order: { id: "727" },
          amount_micros: "25500000",
          currency: "EUR",
        },
      },
    ]);
    expect(adapter.verification_plan({ ...snap(), payload_schema: "levyrail.custom.v1" })).toEqual(
      [],
    );
  });

  it("a plan is built only for a store and an order id of the right form (both end up in a URL)", () => {
    for (const bad of [
      { store: "shop.example.com/x" },
      { store: "SHOP.example.com" },
      { store: "127.0.0.1" },
      { order_id: "../1" },
      { order_id: "0123" },
    ])
      expect(
        adapter.verification_plan({ ...snap(), payload: { ...snap().payload, ...bad } }),
        JSON.stringify(bad),
      ).toEqual([]);
  });

  it("registers next to shopify.refund_order as a delegated-only adapter", () => {
    const reg = createRegistry([shopifyRefundAdapter, adapter]);
    expect(reg.resolve("woocommerce.refund_order", "delegated")).toBe(adapter);
    expect(reg.resolve("woocommerce.refund_order", "managed")).toEqual({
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
const REFUND: FakeWooRefund = {
  id: "9001",
  order_id: "727",
  amount: "25.500000",
  refunded_payment: true,
  date_created_gmt: "2026-12-05T10:00:30",
};
const ORDERS = { "727": "EUR", "728": "EUR" };

describe("what a read proves (spec §4)", () => {
  const plan = () => (adapter.verification_plan(snap())[0] ?? never()).params;
  const read = async (
    f: ReturnType<typeof fakeWooCommerce>,
    reported: string | null = "9001",
    issued = T0,
  ) =>
    judgeWooRefund(
      plan(),
      await f.port({ token_issued_at: issued, reported_object_id: reported })({
        provider: "woocommerce",
        operation: "refunds_for_order",
        params: plan() as never,
        action_id: "a1",
      }),
    );

  it("passes for the refund the agent named: this order, amount, currency, gateway, made after the token", async () => {
    const f = fakeWooCommerce(STORE, ORDERS, [REFUND]);
    const r = await read(f);
    expect(r.result).toBe("pass");
    expect(r.evidence).toEqual({
      provider: "woocommerce",
      verdict: "pass",
      object_id: `${STORE}/refund/9001`,
      object_status: "gateway",
      amount_minor: "2550",
      currency: "EUR",
      created_at: "2026-12-05T10:00:30Z",
      failed: null,
      matched_by: "reported",
      error: null,
    });
  });

  it("port contract, for the worker's read to meet: every request is a GET to the account's host, names its fields, pins dp=6", async () => {
    const f = fakeWooCommerce(STORE, ORDERS, [REFUND]);
    await read(f);
    await read(f, null);
    expect(f.calls.length).toBe(4);
    for (const c of f.calls) {
      expect(c.method).toBe("GET");
      expect(c.host).toBe(STORE);
      expect(c.query._fields).toBeDefined();
    }
    for (const c of f.calls.filter((x) => x.path.includes("/refunds")))
      expect(c.query.dp, c.path).toBe("6");
  });

  it("never VERIFIED: an older refund, another amount or currency, a manual refund, another order", async () => {
    const cases: [Partial<FakeWooRefund>, string][] = [
      [{ date_created_gmt: "2026-12-05T09:00:00" }, "object_older_than_token"],
      [{ amount: "25.499999" }, "amount"],
      [{ amount: "25.5100" }, "amount"],
      [{ amount: "0.000000" }, "amount"],
      [{ refunded_payment: false }, "status"],
    ];
    for (const [patch, failed] of cases) {
      const r = await read(fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, ...patch }]));
      expect(r.result, failed).toBe("fail");
      expect(r.evidence).toMatchObject({ verdict: "mismatch", failed, error: null });
    }
    const usd = await read(fakeWooCommerce(STORE, { "727": "USD" }, [REFUND]));
    expect(usd.result).toBe("fail");
    expect(usd.evidence).toMatchObject({ failed: "currency" });
  });

  it("a manual refund is recorded as manual in the evidence", async () => {
    const r = await read(fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, refunded_payment: false }]));
    expect(r.evidence).toMatchObject({ object_status: "manual", failed: "status" });
  });

  it("money is compared in micros, exactly: 25.50, 25.5 and 25.500000 pass; more digits or a sign do not", async () => {
    for (const amount of ["25.50", "25.5", "25.500000"])
      expect((await read(fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, amount }]))).result).toBe(
        "pass",
      );
    for (const amount of ["25.5000001", "1e1", "-25.50", " 25.50", "25,50", "", "x".repeat(26)]) {
      const r = await read(fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, amount }]));
      expect(r.result, amount).toBe("unknown");
      expect(r.evidence).toMatchObject({ error: "malformed" });
    }
  });

  it("a store that sends its own decimals (25.51 for an approved 25.50) never passes", async () => {
    const r = await read(fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, amount: "25.51" }]));
    expect(r.result).toBe("fail");
    expect(r.evidence).toMatchObject({ failed: "amount" });
  });

  it("a reported id that is not a refund of this order says why", async () => {
    const f = fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, order_id: "728" }]);
    const r = await read(f);
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "reported_not_in_payment" });
    // A port that answers another order's refund under this order's list is caught.
    const g = fakeWooCommerce(STORE, ORDERS, [REFUND]);
    const ok1 = await g.port({ token_issued_at: T0, reported_object_id: "9001" })({
      provider: "woocommerce",
      operation: "refunds_for_order",
      params: plan() as never,
      action_id: "a1",
    });
    const lying =
      ok1.result === "ok"
        ? { ...ok1, objects: ok1.objects.map((o) => ({ ...o, order_id: "999" })) }
        : ok1;
    const w = judgeWooRefund(plan(), lying);
    expect(w.result).toBe("fail");
    expect(w.evidence).toMatchObject({ failed: "wrong_parent" });
  });

  it("time: the store's clock is corrected by its Date header, in a window of 2 seconds", async () => {
    const at = async (created: string, header?: string | null) => {
      const f = fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, date_created_gmt: created }]);
      if (header !== undefined) f.state.date_header = header;
      return read(f);
    };
    expect((await at("2026-12-05T10:00:03")).result).toBe("pass");
    const tie = await at("2026-12-05T10:00:01");
    expect(tie.result).toBe("unknown");
    expect(tie.evidence).toMatchObject({ error: "same_second_as_token" });
    const tie2 = await at("2026-12-05T10:00:00");
    expect(tie2.evidence).toMatchObject({ error: "same_second_as_token" });
    const old = await at("2026-12-05T09:59:57");
    expect(old.result).toBe("fail");
    expect(old.evidence).toMatchObject({ failed: "object_older_than_token" });
    // A store 3 s ahead, a refund 1 s before the token on its own clock: older, not a pass.
    const ahead = await at("2026-12-05T09:59:59", new Date("2026-12-05T10:00:33Z").toUTCString());
    expect(ahead.result).toBe("fail");
    expect(ahead.evidence).toMatchObject({ failed: "object_older_than_token" });
    // The local time is never read: it would pass, the GMT stamp does not.
    const f = fakeWooCommerce(STORE, ORDERS, [
      { ...REFUND, date_created_gmt: "2026-12-05T09:00:00", date_created: "2026-12-05T10:05:00" },
    ]);
    expect((await read(f)).result).toBe("fail");
  });

  it("clock_skew: a Date header 6 seconds off, missing or unreadable, or an object from the future", async () => {
    for (const header of [
      new Date("2026-12-05T10:00:36Z").toUTCString(),
      new Date("2026-12-05T10:00:24Z").toUTCString(),
      null,
      "soon",
    ]) {
      const f = fakeWooCommerce(STORE, ORDERS, [REFUND]);
      f.state.date_header = header;
      const r = await read(f);
      expect(r.result, String(header)).toBe("unknown");
      expect(r.evidence).toMatchObject({ error: "clock_skew" });
    }
    const future = await read(
      fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, date_created_gmt: "2026-12-05T10:00:40" }]),
    );
    expect(future.evidence).toMatchObject({ verdict: "unknown", error: "clock_skew" });
  });

  it("a stamp with an offset or none is malformed, never a pass", async () => {
    for (const date_created_gmt of ["2026-12-05T10:00:30+00:00", "2026-12-05T10:00:30Z", ""]) {
      const r = await read(fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, date_created_gmt }]));
      expect(r.result, date_created_gmt).toBe("unknown");
      expect(r.evidence).toMatchObject({ error: "malformed", created_at: null });
    }
  });

  it("no answer is unknown, never a fail: no credential, store down, a cut list", async () => {
    for (const [mode, error] of [
      ["no_credential", "no_credential"],
      ["unavailable", "provider_unavailable"],
      ["truncated", "list_truncated"],
    ] as const) {
      const f = fakeWooCommerce(STORE, ORDERS, [REFUND]);
      f.state.mode = mode;
      const r = await read(f);
      expect(r.result).toBe("unknown");
      expect(r.evidence).toMatchObject({ verdict: "unknown", error });
    }
    expect(
      (await read(fakeWooCommerce(STORE, ORDERS, [REFUND]), "9001", "not a time")).evidence,
    ).toMatchObject({ error: "invalid_plan" });
    expect(
      judgeWooRefund({ provider: "stripe" }, { result: "unavailable", code: "no_credential" }),
    ).toMatchObject({ result: "unknown", evidence: { error: "invalid_plan", object_id: null } });
  });

  it("a missing order is item_not_found, with or without a reported refund id (#1697)", () => {
    // The port says the order is missing by an `unavailable` read with this code, which is in the
    // closed list of read errors. The judge passes the code through; it does not look at a reported
    // id, so the receipt says the same either way.
    expect(CONNECTOR_READ_ERRORS).toContain("item_not_found");
    const r = judgeWooRefund(plan(), { result: "unavailable", code: "item_not_found" });
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ verdict: "unknown", error: "item_not_found" });
  });

  it("with no reported id: one matching refund after the token passes (matched_by search); none or two do not", async () => {
    const found = await read(fakeWooCommerce(STORE, ORDERS, [REFUND]), null);
    expect(found.result).toBe("pass");
    expect(found.evidence).toMatchObject({
      matched_by: "search",
      object_id: `${STORE}/refund/9001`,
    });
    const none = await read(fakeWooCommerce(STORE, ORDERS, []), null);
    expect(none.result).toBe("unknown");
    expect(none.evidence).toMatchObject({ error: "item_not_found", object_id: null });
    const old = await read(
      fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, date_created_gmt: "2026-12-05T09:59:00" }]),
      null,
    );
    expect(old.evidence).toMatchObject({ verdict: "unknown", error: "item_not_found" });
    const other = await read(
      fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, amount: "10.00" }]),
      null,
    );
    expect(other.evidence).toMatchObject({ error: "item_not_found" });
    const two = await read(
      fakeWooCommerce(STORE, ORDERS, [
        REFUND,
        { ...REFUND, id: "9002", date_created_gmt: "2026-12-05T10:00:31" },
      ]),
      null,
    );
    expect(two.result).toBe("unknown");
    expect(two.evidence).toMatchObject({ error: "ambiguous" });
    // A refund of the token's own second is a tie, and a manual one is a mismatch, not a pass.
    const tie = await read(
      fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, date_created_gmt: "2026-12-05T10:00:01" }]),
      null,
    );
    expect(tie.evidence).toMatchObject({ error: "same_second_as_token", matched_by: "search" });
    const manual = await read(
      fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, refunded_payment: false }]),
      null,
    );
    expect(manual.result).toBe("fail");
    expect(manual.evidence).toMatchObject({ failed: "status", matched_by: "search" });
    // Exactly one refund can be this one: a second that is not provably older (a manual refund, a
    // tie, a stamp from the future) beside a gateway refund of the same amount is ambiguous, never a
    // pass for either (the agent's own refund may be the manual one).
    for (const second of [
      { ...REFUND, id: "9002", refunded_payment: false },
      { ...REFUND, id: "9002", date_created_gmt: "2026-12-05T10:00:01" },
      { ...REFUND, id: "9002", date_created_gmt: "2026-12-05T10:00:40" },
    ]) {
      const two = await read(fakeWooCommerce(STORE, ORDERS, [REFUND, second]), null);
      expect(two.result, JSON.stringify(second)).toBe("unknown");
      expect(two.evidence).toMatchObject({ error: "ambiguous", object_id: null });
    }
    // An older refund of the same amount is not a second candidate.
    const one = await read(
      fakeWooCommerce(STORE, ORDERS, [
        { ...REFUND, id: "9002", date_created_gmt: "2026-12-05T09:00:00" },
        REFUND,
      ]),
      null,
    );
    expect(one.evidence).toMatchObject({ verdict: "pass", object_id: `${STORE}/refund/9001` });
  });

  it("with no reported id, an order of another currency is a mismatch, not 'not found'", async () => {
    const r = await read(fakeWooCommerce(STORE, { "727": "USD" }, [REFUND]), null);
    expect(r.result).toBe("fail");
    expect(r.evidence).toMatchObject({ failed: "currency", matched_by: "search" });
    // The order's currency does not depend on the amount of the refund beside it.
    const odd = await read(
      fakeWooCommerce(STORE, { "727": "USD" }, [{ ...REFUND, amount: "1.000000" }]),
      null,
    );
    expect(odd.evidence).toMatchObject({ failed: "currency", matched_by: "search" });
  });

  it("a refund id of the wrong form is malformed and never in a key", async () => {
    for (const id of ["abc", "0", "012", "1/2", "9".repeat(21), ""]) {
      for (const reported of [id, null]) {
        const r = await read(fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, id }]), reported);
        expect(r.result, `${id}/${String(reported)}`).toBe("unknown");
        expect(r.evidence).toMatchObject({ error: "malformed", object_id: null });
      }
    }
  });

  it("a slow read cannot make an older refund pass: the store's offset is read from the send", async () => {
    // Exact store clock; the request was sent at 10:00:00 (the token's time) and the answer took 5 s.
    // The refund, stamped 09:59:58, is 2 s before the token: a tie, never a pass.
    const slow = (created: string) => {
      const f = fakeWooCommerce(STORE, ORDERS, [{ ...REFUND, date_created_gmt: created }]);
      f.state.sent_at = "2026-12-05T10:00:00.000Z";
      f.state.fetched_at = "2026-12-05T10:00:05.000Z";
      return f;
    };
    const tie = await read(slow("2026-12-05T09:59:58"));
    expect(tie.result).toBe("unknown");
    expect(tie.evidence).toMatchObject({ error: "same_second_as_token" });
    // Provably older even with the 5 s of latency added back.
    expect((await read(slow("2026-12-05T09:59:50"))).evidence).toMatchObject({
      failed: "object_older_than_token",
    });
    // A stamp that is older only because the read was slow is unknown, not a mismatch.
    const mid = await read(slow("2026-12-05T09:59:57"));
    expect(mid.result).toBe("unknown");
    expect(mid.evidence).toMatchObject({ error: "same_second_as_token" });
  });

  it("port contract: the key goes only to the account's store, another store in the payload gets no request", async () => {
    const f = fakeWooCommerce("other.example.com", ORDERS, [REFUND]);
    const r = await read(f);
    expect(r.result).toBe("unknown");
    expect(r.evidence).toMatchObject({ error: "account_mismatch" });
    expect(f.calls).toEqual([]);
  });

  it("two tenants, two stores: each action is judged against its own store's refunds, and the object id names the store", async () => {
    const a = await read(fakeWooCommerce(STORE, ORDERS, [REFUND]));
    const otherPlan = (
      adapter.verification_plan(snap({ ...ok, store: "two.example.org" }))[0] ?? never()
    ).params;
    const fb = fakeWooCommerce("two.example.org", { "727": "EUR" }, [REFUND]);
    const b = judgeWooRefund(
      otherPlan,
      await fb.port({ token_issued_at: T0, reported_object_id: "9001" })({
        provider: "woocommerce",
        operation: "refunds_for_order",
        params: otherPlan as never,
        action_id: "a2",
      }),
    );
    expect(a.evidence.object_id).toBe(`${STORE}/refund/9001`);
    expect(b.evidence.object_id).toBe("two.example.org/refund/9001");
    expect(fb.calls.every((c) => c.host === "two.example.org")).toBe(true);
  });

  it("no content: a canary in the reason, and extra fields a store might send, never reaches the evidence", async () => {
    const canary = "CANARY-reason-4711";
    const planned = (adapter.verification_plan(snap({ ...ok, reason: canary }))[0] ?? never())
      .params;
    const f = fakeWooCommerce(STORE, ORDERS, [
      { ...REFUND, reason: canary, billing: { email: `${canary}@x.test` } } as FakeWooRefund,
    ]);
    const r = judgeWooRefund(
      planned,
      await f.port({ token_issued_at: T0, reported_object_id: "9001" })({
        provider: "woocommerce",
        operation: "refunds_for_order",
        params: planned as never,
        action_id: "a1",
      }),
    );
    expect(JSON.stringify(r)).not.toContain(canary);
    expect(JSON.stringify(plan())).not.toContain("Customer returned");
    // The judge itself, over an answer that carries content the port should have dropped: a reason,
    // an address and an e-mail on the object are not in the evidence.
    const dirty = {
      ...REFUND,
      order_id: "727",
      order_currency: "EUR",
      refunded_payment: true,
      created_gmt: REFUND.date_created_gmt,
      store_date: new Date("2026-12-05T10:00:30Z").toUTCString(),
      sent_at: "2026-12-05T10:00:30.000Z",
      fetched_at: "2026-12-05T10:00:30.000Z",
      reason: canary,
      billing: { email: `${canary}@x.test`, address_1: canary },
    };
    const j = judgeWooRefund(planned, {
      result: "ok",
      context: { token_issued_at: T0, reported_object_id: "9001" },
      objects: [dirty],
      truncated: false,
    });
    expect(j.result).toBe("pass");
    expect(JSON.stringify(j)).not.toContain(canary);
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
  const port = (f: ReturnType<typeof fakeWooCommerce>) => ({
    [CONNECTOR_READ_PORT]: f.port({ token_issued_at: T0, reported_object_id: "9001" }),
  });

  it("present on a pass, not_seen on a mismatch, inconclusive without a port or an answer", async () => {
    const present = await observe(ctx(port(fakeWooCommerce(STORE, ORDERS, [REFUND]))));
    expect(present).toMatchObject({
      kind: "present",
      external_action_id: `${STORE}/refund/9001`,
    });
    const old = fakeWooCommerce(STORE, ORDERS, [
      { ...REFUND, date_created_gmt: "2026-12-05T09:00:00" },
    ]);
    expect((await observe(ctx(port(old)))).kind).toBe("not_seen");
    expect(await observe(ctx({}))).toEqual({ kind: "inconclusive", code: "no_port" });
    const down = fakeWooCommerce(STORE, ORDERS, [REFUND]);
    down.state.mode = "unavailable";
    expect(await observe(ctx(port(down)))).toEqual({
      kind: "inconclusive",
      code: "provider_unavailable",
    });
    const noPlan = {
      ...ctx(port(fakeWooCommerce(STORE, ORDERS, []))),
      snapshot: { ...snap(), payload_schema: "x" },
    };
    expect(await observe(noPlan)).toEqual({ kind: "inconclusive", code: "no_plan" });
  });
});

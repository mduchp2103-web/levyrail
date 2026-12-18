// ADR-011c §4: what the WooCommerce judge stores is what the receipt contract accepts. The judge's
// evidence for a pass, a mismatch and an unknown (with the new `clock_skew`) is wrapped as the API
// stores it and parsed by the contract's own result schema, so a code or key the contract does not
// know would fail here and not only at a customer's receipt.
import { describe, expect, it } from "vitest";
import {
  type WooRefundObject,
  judgeWooRefund,
} from "../../packages/connectors-verified/src/index.js";
import { ActionReceiptV1 } from "../../packages/contracts/src/api/index.js";

const Result = ActionReceiptV1.shape.verification.shape.results.element;
const ID = "01900000-0000-7000-8000-000000000002";
const T0 = "2026-12-05T10:00:00.000Z";
const STORE = "shop.example.com";
const params = {
  provider: "woocommerce",
  store: STORE,
  order: { id: "727" },
  amount_micros: "25500000",
  currency: "EUR",
};
const refund = (over: Partial<WooRefundObject> = {}): WooRefundObject => ({
  id: "9001",
  order_id: "727",
  order_currency: "EUR",
  amount: "25.500000",
  refunded_payment: true,
  created_gmt: "2026-12-05T10:00:30",
  store_date: "Sat, 05 Dec 2026 10:00:30 GMT",
  sent_at: "2026-12-05T10:00:30.000Z",
  fetched_at: "2026-12-05T10:00:30.000Z",
  ...over,
});
const judge = (o: WooRefundObject) =>
  judgeWooRefund(params, {
    result: "ok",
    context: { token_issued_at: T0, reported_object_id: o.id },
    objects: [o],
    truncated: false,
  });
/** As the API stores and shows it: the time of the read and the keys of the other providers. */
const item = (j: ReturnType<typeof judge>) => ({
  result_id: ID,
  check: "connector_read",
  result: j.result,
  checked_at: "2026-12-05T10:00:31Z",
  evidence: {
    fetched_at: "2026-12-05T10:00:31Z",
    last_edited_time: null,
    posted_at: null,
    properties_checked: null,
    ...j.evidence,
  },
});

describe("the WooCommerce judge's evidence is a valid receipt result", () => {
  it("a pass: gateway refund of the approved amount", () => {
    const j = judge(refund());
    expect(j.result).toBe("pass");
    expect(Result.safeParse(item(j)).success).toBe(true);
  });

  it("a mismatch: a manual refund, another amount, an older refund", () => {
    for (const over of [
      { refunded_payment: false },
      { amount: "10.000000" },
      { created_gmt: "2026-12-05T09:00:00" },
    ]) {
      const j = judge(refund(over));
      expect(j.result).toBe("fail");
      expect(Result.safeParse(item(j)).success, JSON.stringify(over)).toBe(true);
    }
  });

  it("an unknown: clock_skew, same_second_as_token, malformed, reported_not_in_payment", () => {
    const cases = [
      judge(refund({ store_date: null })),
      judge(refund({ created_gmt: "2026-12-05T10:00:01" })),
      judge(refund({ amount: "1e1" })),
      judgeWooRefund(params, {
        result: "ok",
        context: { token_issued_at: T0, reported_object_id: "9" },
        objects: [],
        truncated: false,
      }),
    ];
    expect(cases.map((c) => c.evidence.error)).toEqual([
      "clock_skew",
      "same_second_as_token",
      "malformed",
      "reported_not_in_payment",
    ]);
    for (const j of cases) {
      expect(j.result).toBe("unknown");
      expect(Result.safeParse(item(j)).success, String(j.evidence.error)).toBe(true);
    }
  });

  it("search mode: a bad id or another order's refund is malformed, whatever else is wrong with it", () => {
    const search = (objects: WooRefundObject[]) =>
      judgeWooRefund(params, {
        result: "ok",
        context: { token_issued_at: T0, reported_object_id: null },
        objects,
        truncated: false,
      });
    const cases = [
      // wrong currency AND an id of the wrong form: the evidence must still parse (it names no object)
      search([refund({ id: "012", order_currency: "USD" })]),
      search([refund({ id: "9001", order_id: "999" })]),
      judgeWooRefund(params, {
        result: "ok",
        context: { token_issued_at: T0, reported_object_id: "../../products/1" },
        objects: [refund()],
        truncated: false,
      }),
    ];
    for (const j of cases) {
      expect(j.result).toBe("unknown");
      expect(j.evidence.error).toBe("malformed");
      expect(Result.safeParse(item(j)).success, JSON.stringify(j.evidence)).toBe(true);
    }
  });

  it("a value the contract does not know is refused (the test can fail)", () => {
    const j = judge(refund({ store_date: null }));
    const good = item(j);
    const bad = { ...good, evidence: { ...good.evidence, error: "not_a_code" } };
    expect(Result.safeParse(bad).success).toBe(false);
  });
});

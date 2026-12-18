// ADR-011c §4: what the WooCommerce product judge stores is what the receipt contract accepts, for
// each verdict and for the checks that name no object (a product of the wrong form never reaches
// evidence as an id). Parsed by the contract's own result schema, as the refund judge's test does.
import { describe, expect, it } from "vitest";
import {
  type WooProductObject,
  judgeWooProduct,
} from "../../packages/connectors-verified/src/index.js";
import { ActionReceiptV1 } from "../../packages/contracts/src/api/index.js";

const Result = ActionReceiptV1.shape.verification.shape.results.element;
const ID = "01900000-0000-7000-8000-000000000003";
const T0 = "2026-12-05T10:00:00.000Z";
const params = {
  provider: "woocommerce",
  store: "shop.example.com",
  slug: "blue-mug",
  name: "Blue mug",
  status: "publish",
};
const product = (over: Partial<WooProductObject> = {}): WooProductObject => ({
  id: "321",
  slug: "blue-mug",
  name: "Blue mug",
  status: "publish",
  type: "simple",
  created_gmt: "2026-12-05T10:00:30",
  store_date: "Sat, 05 Dec 2026 10:00:30 GMT",
  sent_at: "2026-12-05T10:00:30.000Z",
  fetched_at: "2026-12-05T10:00:30.000Z",
  ...over,
});
const judge = (objects: WooProductObject[]) =>
  judgeWooProduct(params, {
    result: "ok",
    context: { token_issued_at: T0, reported_object_id: null },
    objects,
    truncated: false,
  });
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

describe("the WooCommerce product judge's evidence is a valid receipt result", () => {
  it("a pass: the approved name and status, made after the token", () => {
    const j = judge([product()]);
    expect(j.result).toBe("pass");
    expect(j.evidence).toMatchObject({ object_id: "shop.example.com/product/321" });
    expect(Result.safeParse(item(j)).success).toBe(true);
  });

  it("a mismatch: another name, another status, an older product", () => {
    for (const over of [
      { name: "Red mug" },
      { status: "draft" },
      { created_gmt: "2026-12-05T09:00:00" },
    ]) {
      const j = judge([product(over)]);
      expect(j.result).toBe("fail");
      expect(Result.safeParse(item(j)).success, JSON.stringify(over)).toBe(true);
    }
  });

  it("an unknown: not found, ambiguous, malformed, clock_skew, same second", () => {
    const cases = [
      judge([]),
      judge([product(), product({ id: "322" })]),
      judge([product({ id: "012" })]),
      judge([product({ id: "012", name: "Red mug", status: "draft" })]),
      judge([product({ type: "variation" })]),
      judge([product({ store_date: null })]),
      judge([product({ created_gmt: "2026-12-05T10:00:01" })]),
    ];
    expect(cases.map((c) => c.evidence.error)).toEqual([
      "item_not_found",
      "ambiguous",
      "malformed",
      "malformed",
      "malformed",
      "clock_skew",
      "same_second_as_token",
    ]);
    for (const j of cases) {
      expect(j.result).toBe("unknown");
      expect(Result.safeParse(item(j)).success, String(j.evidence.error)).toBe(true);
    }
    // a product id of the wrong form is never an object id in evidence
    expect(cases[2]?.evidence.object_id).toBeNull();
  });
});

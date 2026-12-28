// A refund that was made twice is never VERIFIED as one refund (hard rule 6, ADR-032 §3.7), also when
// the agent names one of the two. A refund that is something else does not stand in the way.
import { describe, expect, it } from "vitest";
import { judgeRefunds, type Candidate } from "../src/judge.js";
import { judgeShopifyRefund, judgeStripeRefund } from "../src/index.js";
import { fakeShopify } from "./support/fake-shopify.js";
import { fakeStripe } from "./support/fake-stripe.js";

const TOKEN = "2026-12-05T10:00:00.000Z";
const AFTER = "2026-12-05T10:00:30.000Z";
const LATER = "2026-12-05T10:00:40.000Z";

describe.each([
  { provider: "stripe", success: "succeeded", parent: "pi_1", other: "pi_2" },
  { provider: "shopify", success: "success", parent: "450789469", other: "450789470" },
])("$provider: the agent names one refund", ({ provider, success, parent, other }) => {
  const want = { provider, parent, amount_minor: "5000", currency: "USD", success };
  const one: Candidate = {
    id: "r-1",
    parent,
    amount_minor: "5000",
    currency: "USD",
    status: success,
    created_at: AFTER,
  };
  const judge = (objects: readonly Candidate[], reported: string | null = "r-1") =>
    judgeRefunds(want, {
      result: "objects",
      objects,
      truncated: false,
      context: { token_issued_at: TOKEN, reported_object_id: reported },
    } as never);

  it("passes when it is the only one", () => {
    expect(judge([one])).toMatchObject({ result: "pass", evidence: { object_id: "r-1" } });
  });

  it.each([
    ["made a moment later", { created_at: LATER }, { error: "ambiguous" }],
    ["on its way", { created_at: LATER, status: "pending" }, { error: "pending" }],
    [
      "waiting for the customer",
      { created_at: LATER, status: "requires_action" },
      { failed: "status" },
    ],
    ["of a status we do not know", { created_at: LATER, status: "on_hold" }, { failed: "status" }],
    [
      "made in the very second of the token",
      { created_at: TOKEN },
      { error: "same_second_as_token" },
    ],
    ["with a time that cannot be read", { created_at: "yesterday" }, { error: "malformed" }],
  ])("a second one %s: ambiguous, whichever is named", (_, change, own) => {
    const two = { ...one, id: "r-2", ...change };
    for (const objects of [
      [one, two],
      [two, one],
    ])
      expect(judge(objects)).toMatchObject({
        result: "unknown",
        evidence: {
          verdict: "unknown",
          error: "ambiguous",
          object_id: "r-1",
          matched_by: "reported",
          failed: null,
        },
      });
    // The other one is named: `ambiguous` if it passes by itself, else what is wrong with it.
    expect(judge([one, two], "r-2")).toMatchObject({
      result: "failed" in own ? "fail" : "unknown",
      evidence: { ...own, object_id: "r-2" },
    });
    // Nothing was reported: the one that passes could still be either.
    for (const objects of [
      [one, two],
      [two, one],
    ])
      expect(judge(objects, null)).toMatchObject({
        result: "unknown",
        evidence: { error: "ambiguous", object_id: null },
      });
  });

  it.each([
    ["older than the token", { created_at: "2026-12-05T09:59:59.000Z" }],
    ["of another amount", { amount_minor: "4999" }],
    ["in another currency", { currency: "EUR" }],
    ["that failed", { status: "failed" }],
    ["that was canceled", { status: "canceled" }],
    ["that ended in a failure", { status: "failure" }],
    ["that ended in an error", { status: "error" }],
    ["of another payment or order", { parent: other }],
  ])("one %s is no second refund: it passes", (_, change) => {
    const objects = [{ ...one, id: "r-2", created_at: LATER, ...change }, one];
    expect(judge(objects).result).toBe("pass");
    expect(judge(objects, null)).toMatchObject({ result: "pass", evidence: { object_id: "r-1" } });
  });

  it("a mismatch stays a mismatch, with a refund that matches beside it", () => {
    const wrong = { ...one, id: "r-2", amount_minor: "4999" };
    expect(judge([one, wrong], "r-2")).toMatchObject({
      result: "fail",
      evidence: { failed: "amount" },
    });
  });
});

describe("through each provider's own judge and read", () => {
  const context = { token_issued_at: TOKEN, reported_object_id: "1" };
  const stripe = { id: "1", payment_intent: "pi_1", amount: "5000", currency: "usd", status: "succeeded" } as const; // prettier-ignore
  const shopify = { id: "1", order_id: "42", amount: "5000", currency: "USD", status: "success" } as const; // prettier-ignore

  it("stripe", async () => {
    const params = { provider: "stripe", payment: { kind: "payment_intent", id: "pi_1" }, amount_minor: "5000", currency: "USD" }; // prettier-ignore
    const read = async (second: string) => {
      const refunds = [
        { ...stripe, created: Date.parse(AFTER) / 1000 },
        { ...stripe, id: "2", payment_intent: second, created: Date.parse(LATER) / 1000 },
      ];
      const req = { provider: "stripe", operation: "refunds_for_payment", params, action_id: "a1" };
      return judgeStripeRefund(params, await fakeStripe(refunds).port(context)(req as never));
    };
    expect(await read("pi_1")).toMatchObject({
      result: "unknown",
      evidence: { error: "ambiguous" },
    });
    expect((await read("pi_2")).result).toBe("pass");
  });

  it("shopify", async () => {
    const shop = "a.myshopify.com";
    const params = { provider: "shopify", shop, order: { id: "42" }, amount_minor: "5000", currency: "USD" }; // prettier-ignore
    const read = async (second: string) => {
      const refunds = [
        { ...shopify, created_at: AFTER },
        { ...shopify, id: "2", order_id: second, created_at: LATER },
      ];
      const req = { provider: "shopify", operation: "refunds_for_order", params, action_id: "a1" };
      return judgeShopifyRefund(
        params,
        await fakeShopify(shop, refunds).port(context)(req as never),
      );
    };
    expect(await read("42")).toMatchObject({ result: "unknown", evidence: { error: "ambiguous" } });
    expect((await read("43")).result).toBe("pass");
  });
});

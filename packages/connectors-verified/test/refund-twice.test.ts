// A refund that was made twice is never VERIFIED as one refund (hard rule 6, ADR-032 §3.7), also when
// the agent names one of the two. A refund that is something else does not stand in the way.
import { describe, expect, it } from "vitest";
import { judgeRefunds, type Candidate } from "../src/judge.js";
import { judgeWooRefund } from "../src/index.js";
import { type FakeWooRefund, fakeWooCommerce } from "./support/fake-woocommerce.js";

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
    ["made a moment later", { created_at: LATER }],
    ["on its way", { created_at: LATER, status: "pending" }],
    ["made in the very second of the token", { created_at: TOKEN }],
    ["with a time that cannot be read", { created_at: "yesterday" }],
  ])("a second one %s: ambiguous, whichever is named", (_, change) => {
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
    expect(judge([one, two], "r-2").result).not.toBe("pass");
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

describe("woocommerce: the agent names one refund", () => {
  const params = {
    provider: "woocommerce",
    store: "shop.example.com",
    order: { id: "727" },
    amount_micros: "25500000",
    currency: "EUR",
  };
  const one: FakeWooRefund = {
    id: "9001",
    order_id: "727",
    amount: "25.500000",
    refunded_payment: true,
    date_created_gmt: "2026-12-05T10:00:30",
  };
  const judge = async (refunds: FakeWooRefund[], reported = "9001") =>
    judgeWooRefund(
      params,
      await fakeWooCommerce(params.store, { "727": "EUR" }, refunds).port({
        token_issued_at: TOKEN,
        reported_object_id: reported,
      })({
        provider: "woocommerce",
        operation: "refunds_for_order",
        params: params as never,
        action_id: "a1",
      }),
    );

  it.each([
    ["by the gateway", { date_created_gmt: "2026-12-05T10:00:31" }],
    ["by hand", { refunded_payment: false }],
    ["in the very second of the token", { date_created_gmt: "2026-12-05T10:00:01" }],
  ])("a second one %s: ambiguous", async (_, change) => {
    const two = { ...one, id: "9002", ...change };
    for (const refunds of [
      [one, two],
      [two, one],
    ])
      expect(await judge(refunds)).toMatchObject({
        result: "unknown",
        evidence: {
          error: "ambiguous",
          object_id: "shop.example.com/refund/9001",
          matched_by: "reported",
          failed: null,
        },
      });
  });

  it.each([
    ["older than the token", { date_created_gmt: "2026-12-05T09:00:00" }],
    ["of another amount", { amount: "10.00" }],
  ])("one %s is no second refund: it passes", async (_, change) => {
    expect((await judge([{ ...one, id: "9002", ...change }, one])).result).toBe("pass");
  });
});

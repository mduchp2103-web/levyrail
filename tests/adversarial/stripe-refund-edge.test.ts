import { expect, it } from "vitest";
import {
  judgeStripeRefund,
  stripeRefundAdapter,
  STRIPE_REFUND_ERROR_CODES,
  type StripeRefundObject,
  type StripeRefundReadParams,
} from "../../packages/connectors-verified/src/index.js";

const payload = {
  charge: "ch_original",
  amount: { amount_micros: "1000000", currency: "USD" },
  reason: "requested_by_customer",
};
const cost = {
  state: "known",
  amount_micros: "0",
  currency: "USD",
  basis: "customer_estimate",
} as const;

const params: StripeRefundReadParams = {
  provider: "stripe",
  payment: { kind: "charge", id: payload.charge },
  amount_minor: "100",
  currency: "USD",
};
const issued = "2026-12-05T12:00:00.000Z";
const refund: StripeRefundObject = {
  id: "re_named",
  payment_intent: null,
  charge: payload.charge,
  amount_minor: "100",
  currency: "USD",
  status: "succeeded",
  created_at: issued,
};

const judge = (objects: readonly StripeRefundObject[]) =>
  judgeStripeRefund(params, {
    result: "ok",
    context: { token_issued_at: issued, reported_object_id: refund.id },
    objects,
    truncated: false,
  });

it("binds the named refund to the charge even when another refund of the right charge is present", () => {
  expect(judge([refund])).toMatchObject({
    result: "unknown",
    evidence: { error: "same_second_as_token", object_id: refund.id },
  });
  const unrelated = { ...refund, charge: "ch_other" };
  const sibling = { ...refund, id: "re_sibling" };
  expect(judge([sibling, unrelated])).toMatchObject({
    result: "fail",
    evidence: { failed: "wrong_parent", object_id: unrelated.id },
  });
});

it("distinguishes an older named refund from one created at the exact token second", () => {
  expect(judge([refund])).toMatchObject({
    result: "unknown",
    evidence: { error: "same_second_as_token" },
  });
  expect(judge([{ ...refund, created_at: "2026-12-05T11:59:59.000Z" }])).toMatchObject({
    result: "fail",
    evidence: { failed: "object_older_than_token" },
  });
});

it("accepts the matching refund created one second after the token", () => {
  const later = { ...refund, created_at: "2026-12-05T12:00:01.000Z" };
  expect(judge([later])).toMatchObject({
    result: "pass",
    evidence: { object_id: refund.id, matched_by: "reported" },
  });
});

it("keeps the refund separate from the zero estimate and closes the payload error vocabulary", () => {
  const prepared = stripeRefundAdapter.prepare(payload);
  expect(stripeRefundAdapter.estimate(prepared, cost)).toEqual(cost);
  expect(() =>
    stripeRefundAdapter.estimate(prepared, { ...cost, amount_micros: "1000000" }),
  ).toThrow(expect.objectContaining({ code: "invalid_estimate" }));
  expect(new Set(STRIPE_REFUND_ERROR_CODES)).toEqual(
    new Set([
      "unknown_field",
      "missing_field",
      "invalid_payment",
      "invalid_amount",
      "invalid_currency",
      "invalid_reason",
      "invalid_account",
    ]),
  );
});

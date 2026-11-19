import { type FallbackPolicy } from "@levyrail/contracts";
import type { HTTPRequestContext } from "@x402/core/server";
import { describe, expect, it } from "vitest";
import { type TaxPaymentOption, levyrailTax } from "../src/index.js";

const OPTION: TaxPaymentOption = {
  scheme: "exact",
  network: "eip155:8453",
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  asset_id: "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  decimals: 6,
  payTo: "0x1111111111111111111111111111111111111111",
  price_atomic: "20000",
};
const ctx = {
  adapter: { getHeader: () => undefined, getUrl: () => "https://shop.example/paid" },
  paymentHeader: undefined,
} as unknown as HTTPRequestContext;

const gross: FallbackPolicy = {
  policy_ref: "p",
  rules: [
    {
      match: { jurisdiction: "*", buyer_type: "*", supply_type: "electronic_service" },
      action: "gross_fallback",
      gross_prices: [
        {
          network: "eip155:8453",
          asset_id: OPTION.asset_id,
          pay_to: `eip155:8453:${OPTION.payTo}`,
          amount_atomic: "24600",
          net_atomic: "20000",
        },
      ],
      approved_by: "founder",
      approved_at: "2026-11-19T00:00:00Z",
      risk_limit: {
        max_count_per_day: 10,
        max_total_per_day: [{ asset_id: OPTION.asset_id, amount_atomic: "1000000" }],
      },
    },
  ],
};

const tax = (body: unknown, policy: FallbackPolicy | null) =>
  levyrailTax({
    quoteEndpoint: "https://levyrail.test/v1/quotes",
    apiKey: "k",
    jwksUrl: "https://levyrail.test/jwks",
    fallbackPolicy: policy,
    supplyType: "electronic_service",
    priceIncludesTax: false,
    tenantId: "org_test",
    fetch: () => Promise.resolve(Response.json(body)),
    logger: { warn: () => undefined },
  });

describe("a quote response without a quote (status only)", () => {
  const body = {
    status: "needs_review",
    quote: null,
    review_reasons: ["SMALL_SELLER_THRESHOLD_UNKNOWN"],
  };
  it("blocks by default, with the situation of its status", async () => {
    expect(await tax(body, null).prepare(ctx, [OPTION])).toMatchObject({
      kind: "blocked",
      situation: "quote_needs_review",
      detail: "SMALL_SELLER_THRESHOLD_UNKNOWN",
    });
  });
  it("follows the seller's FallbackPolicy when it has a rule", async () => {
    expect(await tax(body, gross).prepare(ctx, [OPTION])).toMatchObject({
      kind: "fallback",
      situation: "quote_needs_review",
    });
  });
  it("a body that says nothing useful is still a Levyrail failure", async () => {
    expect(await tax({ hello: 1 }, null).prepare(ctx, [OPTION])).toMatchObject({
      kind: "blocked",
      situation: "levyrail_5xx",
    });
  });
});

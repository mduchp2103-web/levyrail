import type { Quote, QuoteOption } from "@levyrail/contracts";
import { type Db, saveFactsSnapshot } from "../src/index.js";
import { payment } from "./supply-fixtures.js";

// Format test data in the shape of @levyrail/contracts. Not a statement of law.
export const BASE = "eip155:8453";
export const USDC_BASE = "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const PAY_TO = "eip155:8453:0x209693Bc6afc0C5328bA36FaF03C514EF312287C";

export const option: QuoteOption = {
  scheme: "exact",
  network: BASE,
  pay_to: PAY_TO,
  payment: {
    asset_id: "eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    amount_atomic: "24600",
    decimals: 6,
    display: "0.0246",
  },
  price_split: { net: "0.02", tax: "0.0046" },
  tax: {
    tax_currency: "PLN",
    taxable_base: "0.073024",
    tax_amount: "0.01679552",
    rate: "0.23",
    fx: {
      rate: "3.6512",
      source: "NBP table A",
      rate_date: "2027-03-03",
      method: "previous_business_day",
      anchor: "test",
    },
    valuation: {
      method: "peg",
      rate: "1",
      source: "issuer",
      as_of: "2027-03-04T10:00:00Z",
      peg: "USD",
      depeg: false,
    },
    rounding_policy_id: "PL-VAT-invoice-2dp",
  },
};

let n = 0;
export async function storedQuoteInput(
  db: Db,
  orgId: string,
  over: Partial<Quote> = {},
): Promise<Quote> {
  n += 1;
  const { hash } = await saveFactsSnapshot(db, orgId, { test: n });
  const suffix = n.toString(16).padStart(12, "0");
  return {
    quote_id: `qt_0190a5b2-7c3d-7e4f-8a1b-${suffix}`,
    state: "issued",
    use_policy: "single_use",
    max_uses: null,
    issued_at: "2027-03-04T10:15:00Z",
    expires_at: "2027-03-04T10:20:00Z",
    status: "calculated",
    facts_snapshot_hash: hash,
    jurisdiction: "PL",
    tax_type: "vat",
    mechanism: "standard",
    vat_category: "S",
    exemption_reason_code: null,
    liability_role: "seller",
    buyer_status_basis: "none",
    tax_profile_ref: null,
    seller_tax_id: null,
    invoice_policy: "periodic_summary",
    evidence_receipt: { receipt_id: "rcpt_1", url: "https://levyrail.com/r/rcpt_1" },
    rule_packs: ["PL@2026-11-17.1"],
    review_reasons: [],
    resource: "https://api.example.com/weather",
    options: [option],
    ...over,
  };
}

export const IN_TIME = new Date("2027-03-04T10:16:00Z");
export const LATE = new Date("2027-03-04T10:21:00Z");

/** A USDC payment on Base of `amount` smallest units. */
export const usdcPayment = (db: Db, orgId: string, ref: string, amount = 24_600n) =>
  payment(db, orgId, ref, amount, { assetId: USDC_BASE, decimals: 6 });

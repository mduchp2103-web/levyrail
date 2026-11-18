import type { Quote, QuoteOption } from "../src/index.js";

// Illustrative numbers from Levyrail V2.1 (PL B2C 23%: net 20000 + tax 4600 = 24600 USDC
// smallest units). The FX rate is made up for the test; none of this is a statement of law.
export const BASE = "eip155:8453";
export const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const USDC_SOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const PAY_TO_BASE = "0x209693Bc6afc0C5328bA36FaF03C514EF312287C";
export const PAY_TO_SOL = "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4";

const tax = {
  tax_currency: "PLN",
  taxable_base: "0.073024",
  tax_amount: "0.01679552",
  rate: "0.23",
  fx: {
    rate: "3.6512",
    source: "NBP table A",
    rate_date: "2027-03-03",
    method: "previous_business_day",
    anchor: "PL VAT Act art. 31a",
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
};

export const baseOption: QuoteOption = {
  scheme: "exact",
  network: BASE,
  pay_to: `${BASE}:${PAY_TO_BASE}`,
  payment: {
    asset_id: `${BASE}/erc20:${USDC_BASE}`,
    amount_atomic: "24600",
    decimals: 6,
    display: "0.0246",
  },
  price_split: { net: "0.02", tax: "0.0046" },
  tax,
};

export const solanaOption: QuoteOption = {
  ...baseOption,
  network: SOLANA,
  pay_to: `${SOLANA}:${PAY_TO_SOL}`,
  payment: {
    asset_id: `${SOLANA}/token:${USDC_SOL}`,
    amount_atomic: "24600",
    decimals: 6,
    display: "0.0246",
  },
};

export function plQuote(over: Partial<Quote> = {}): Quote {
  return {
    quote_id: "qt_0190a5b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b",
    state: "issued",
    use_policy: "single_use",
    max_uses: null,
    issued_at: "2027-03-04T10:15:00Z",
    expires_at: "2027-03-04T10:20:00Z",
    status: "calculated",
    facts_snapshot_hash: "a".repeat(64),
    jurisdiction: "PL",
    tax_type: "vat",
    mechanism: "standard",
    vat_category: "S",
    exemption_reason_code: null,
    liability_role: "seller",
    buyer_status_basis: "none",
    tax_profile_ref: null,
    seller_tax_id: "PL5260001246",
    invoice_policy: "periodic_summary",
    evidence_receipt: { receipt_id: "rcpt_1", url: "https://levyrail.com/r/rcpt_1" },
    rule_packs: ["PL@2026-11-17.1"],
    review_reasons: [],
    resource: "https://api.example.com/weather",
    options: [baseOption, solanaOption],
    ...over,
  };
}

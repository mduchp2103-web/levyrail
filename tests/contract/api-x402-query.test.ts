// The resource's query of an x402 payment (ADR-009 §2.3a; docs/api-spec-v1.md §4.14): the receipt
// carries only the hash of a query, optional, so a receipt that predates it stays valid.
import { describe, expect, it } from "vitest";
import { ReceiptX402 } from "../../packages/contracts/src/api/index.js";

const WALLET = "0x1111111111111111111111111111111111111111";
const block = {
  wallet: WALLET,
  network: "eip155:8453",
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  pay_to: "0x2222222222222222222222222222222222222222",
  resource: "https://api.example.com/v1/report",
  amount: "1250000",
  amount_display: "1.25",
  asset_symbol: "USDC",
  limit: {
    max_per_payment: "5000000",
    max_per_day: "20000000",
    max_per_month: null,
    left_today: "18750000",
    left_this_month: null,
  },
  counted_day: "2026-12-10",
  state: "held",
  reported: null,
  mismatch: [],
  note: "not_sent_by_levyrail",
};
const HASH = "a".repeat(64);
const ok = (v: unknown) => ReceiptX402.safeParse(v).success;

describe("resource_query_sha256 of the x402 receipt block", () => {
  it("is optional: a receipt without it, as today's, is still valid", () => {
    expect(ok(block)).toBe(true);
  });
  it("is a lower-case SHA-256 hex, or null", () => {
    expect(ok({ ...block, resource_query_sha256: HASH })).toBe(true);
    expect(ok({ ...block, resource_query_sha256: null })).toBe(true);
  });
  it("refuses anything else: upper case, a short hash, a number, the query itself", () => {
    for (const bad of [
      "A".repeat(64),
      "a".repeat(63),
      "a".repeat(65),
      `${"a".repeat(63)}g`,
      "month=2026-11",
      1,
    ])
      expect(ok({ ...block, resource_query_sha256: bad }), String(bad)).toBe(false);
  });
});

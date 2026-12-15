// The on-chain check of an x402 payment (ADR-019, ADR-019a; docs/api-spec-v1.md §4.14a, `planned`):
// the nonce on the token response, the `chain_payment` result and its private evidence, and the
// `testnet` flag of the receipt's x402 block. Whole valid values, then one change per rule.
import { describe, expect, it } from "vitest";
import {
  CHAIN_PAYMENT_REASONS,
  ChainPaymentResult,
  ExecutionTokenResponse,
  ReceiptX402,
} from "../../packages/contracts/src/api/index.js";

const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) =>
  schema.safeParse(v).success;
const T = "2026-12-18T10:00:00Z";
const WALLET = `0x${"1".repeat(40)}`;
const PAY_TO = `0x${"2".repeat(40)}`;
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const SOL_WALLET = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

const evidence = {
  network: "eip155:8453",
  transaction: `0x${"ab".repeat(32)}`,
  block: { number: "24000000", slot: null, hash: `0x${"cd".repeat(32)}` },
  position: { log_index: 7, outer: null, inner: null },
  payer: WALLET,
  payee: PAY_TO,
  asset: USDC,
  amount: "1000000",
  nonce_matched: true,
  final: true,
  sources: [
    { label: "operator-a", reading_sha256: "a".repeat(64) },
    { label: "operator-b", reading_sha256: "b".repeat(64) },
  ],
  reason: null,
  failed: [],
  builder_codes: { read: "ok", present: true, levyrail_in_s: true },
  fetched_at: T,
};
const result = (r: string, e: Record<string, unknown>) => ({
  result_id: "01900000-0000-7000-8000-0000000000c1",
  check: "chain_payment",
  result: r,
  checked_at: T,
  evidence: { ...evidence, ...e },
});
const unknownOf = (reason: string) =>
  result("unknown", {
    reason,
    block: null,
    position: null,
    payer: null,
    payee: null,
    asset: null,
    amount: null,
    nonce_matched: null,
    final: null,
    sources: [],
    builder_codes: null,
  });

describe("the payment nonce on the token response", () => {
  const token = {
    action_id: "01900000-0000-7000-8000-0000000000aa",
    execution_token: "t",
    expires_at: T,
    snapshot_hash: "a".repeat(64),
  };
  it("is optional, 0x and 64 lower-case hex", () => {
    expect(ok(ExecutionTokenResponse, token)).toBe(true);
    expect(ok(ExecutionTokenResponse, { ...token, x402: { nonce: `0x${"0f".repeat(32)}` } })).toBe(
      true,
    );
    for (const nonce of [`0x${"0F".repeat(32)}`, "0f".repeat(32), `0x${"0f".repeat(31)}`, null])
      expect(ok(ExecutionTokenResponse, { ...token, x402: { nonce } }), String(nonce)).toBe(false);
    expect(ok(ExecutionTokenResponse, { ...token, x402: {} })).toBe(false);
    expect(
      ok(ExecutionTokenResponse, { ...token, x402: { nonce: `0x${"0".repeat(64)}`, a: 1 } }),
    ).toBe(false);
  });
});

describe("a chain_payment result", () => {
  it("passes on a final reading of a bound transfer on two sources", () => {
    expect(ok(ChainPaymentResult, result("pass", {}))).toBe(true);
    const solana = {
      network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      transaction: "5".repeat(88),
      block: { number: null, slot: "300000000", hash: "H".repeat(44) },
      position: { log_index: null, outer: 2, inner: null },
      payer: SOL_WALLET,
      payee: SOL_WALLET.replace("9", "8"),
      asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      builder_codes: null,
    };
    expect(ok(ChainPaymentResult, result("pass", solana))).toBe(true);
  });

  it("refuses a pass that is not a final bound reading of every field on two sources", () => {
    for (const bad of [
      { reason: "unbound_transfer" },
      { failed: ["amount"] },
      { nonce_matched: false },
      { nonce_matched: null },
      { final: false },
      { sources: evidence.sources.slice(0, 1) },
      { sources: [evidence.sources[0], { label: "operator-b", reading_sha256: null }] },
      { block: null },
      { position: null },
      { payer: null },
      { payee: null },
      { asset: null },
      { amount: null },
    ])
      expect(ok(ChainPaymentResult, result("pass", bad)), JSON.stringify(bad)).toBe(false);
  });

  it("fails only with what failed and no reason", () => {
    for (const failed of [["payee"], ["amount"], ["failed_transaction"], ["payee", "amount"]])
      expect(ok(ChainPaymentResult, result("fail", { failed })), failed.join()).toBe(true);
    expect(ok(ChainPaymentResult, result("fail", { failed: [] }))).toBe(false);
    expect(ok(ChainPaymentResult, result("fail", { failed: ["payer"] }))).toBe(false);
    expect(
      ok(ChainPaymentResult, result("fail", { failed: ["payee"], reason: "split_payment" })),
    ).toBe(false);
  });

  it("is unknown with each reason, and names nothing failed", () => {
    expect(CHAIN_PAYMENT_REASONS.length).toBe(19);
    for (const reason of CHAIN_PAYMENT_REASONS)
      expect(ok(ChainPaymentResult, unknownOf(reason)), reason).toBe(true);
    expect(ok(ChainPaymentResult, result("unknown", { reason: null }))).toBe(false);
    expect(ok(ChainPaymentResult, result("unknown", { reason: "held" }))).toBe(false);
    const named = unknownOf("sources_disagree");
    expect(
      ok(ChainPaymentResult, { ...named, evidence: { ...named.evidence, failed: ["amount"] } }),
    ).toBe(false);
  });

  it("holds no URL, key or free text: closed shapes and labels", () => {
    for (const bad of [
      { url: "https://rpc.example.com/key" },
      { sources: [{ label: "https://rpc.example.com/key", reading_sha256: "a".repeat(64) }] },
      { sources: [{ label: "a", reading_sha256: "a".repeat(64), url: "https://x" }] },
      { sources: [...evidence.sources, { label: "c", reading_sha256: "c".repeat(64) }] },
      { builder_codes: { read: "ok", present: true, levyrail_in_s: true, code: "x" } },
      { payer: `0x${"A".repeat(40)}` },
      { payer: "0OIl".repeat(10) },
      { amount: "01" },
      { amount: 1000000 },
      { block: { number: "1", slot: null, hash: "h", extra: 1 } },
      { position: { log_index: -1, outer: null, inner: null } },
    ])
      expect(ok(ChainPaymentResult, result("pass", bad)), JSON.stringify(bad)).toBe(false);
  });
});

describe("the testnet flag of the receipt's x402 block", () => {
  const block = {
    wallet: WALLET,
    network: "eip155:84532",
    asset: USDC,
    pay_to: PAY_TO,
    resource: "https://api.example.com/data",
    amount: "1000000",
    amount_display: "1",
    asset_symbol: "USDC",
    limit: {
      max_per_payment: "5000000",
      max_per_day: null,
      max_per_month: null,
      left_today: null,
      left_this_month: null,
    },
    counted_day: "2026-12-18",
    state: "held",
    reported: null,
    mismatch: [],
    note: "not_sent_by_levyrail",
  };
  it("is an optional boolean", () => {
    expect(ok(ReceiptX402, block)).toBe(true);
    expect(ok(ReceiptX402, { ...block, testnet: true })).toBe(true);
    expect(ok(ReceiptX402, { ...block, testnet: false })).toBe(true);
    expect(ok(ReceiptX402, { ...block, testnet: "true" })).toBe(false);
    expect(ok(ReceiptX402, { ...block, testnet: null })).toBe(false);
  });
});

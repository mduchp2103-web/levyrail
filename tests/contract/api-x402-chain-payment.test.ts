// The on-chain check of an x402 payment (ADR-019, ADR-019a; docs/api-spec-v1.md §4.14a, `planned`):
// the nonce on the token response, the `chain_payment` result and its private evidence, the rules
// that tie it to the receipt of an x402 payment, and the `testnet` flag of the receipt's x402
// block. Whole valid values, then one change per rule.
import { describe, expect, it } from "vitest";
import {
  ActionReceiptV1,
  CHAIN_PAYMENT_REASONS,
  ChainPaymentResult,
  ExecutionTokenResponse,
  PublicUnsignedReason,
  ReceiptX402,
  UnsignedReason,
} from "../../packages/contracts/src/api/index.js";
import openapi from "../../apps/api/openapi.json" with { type: "json" };

type Schema = { safeParse: (v: unknown) => { success: boolean } };
const ok = (schema: Schema, v: unknown) => schema.safeParse(v).success;
const T = "2026-12-18T10:00:00Z";
const T2 = "2026-12-18T11:00:00Z";
const ID = "01900000-0000-7000-8000-000000000001";
const ID2 = "01900000-0000-7000-8000-000000000002";
const ACTION = "01900000-0000-7000-8000-0000000000aa";
const H = "a".repeat(64);
const WALLET = `0x${"1".repeat(40)}`;
const PAY_TO = `0x${"2".repeat(40)}`;
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const NONCE = `0x${"0f".repeat(32)}`;
const SOL_WALLET = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SOL_PAY_TO = "8WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const sources = [
  { label: "operator-a", reading_version: 1, reading_sha256: "a".repeat(64) },
  { label: "operator-b", reading_version: 1, reading_sha256: "b".repeat(64) },
];
const evidence = {
  network: "eip155:8453",
  transaction: `0x${"ab".repeat(32)}`,
  block: { number: "24000000", hash: `0x${"cd".repeat(32)}` },
  chain_specific: {
    family: "evm",
    log_index: 7,
    builder_codes: { source: "operator-a", read: "ok", present: true, levyrail_in_s: true },
  },
  payer: WALLET,
  payee: PAY_TO,
  asset: USDC,
  amount: "1000000",
  nonce: NONCE,
  nonce_matched: true,
  final: true,
  sources,
  reason: null,
  failed: [],
  fetched_at: T,
};
const solana = {
  network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  transaction: "5".repeat(88),
  block: { number: "300000000", hash: null },
  chain_specific: { family: "solana", outer: 2, inner: null, recent_blockhash: "H".repeat(44) },
  payer: SOL_WALLET,
  payee: SOL_PAY_TO,
  asset: SOL_USDC,
};
const result = (r: string, e: object) => ({
  result_id: ID2,
  check: "chain_payment",
  result: r,
  checked_at: T,
  evidence: { ...evidence, ...e },
});
/** An unknown that reached nothing beyond the request. */
const unknownOf = (reason: string, e: object = {}) =>
  result("unknown", {
    reason,
    block: null,
    chain_specific: null,
    payer: null,
    payee: null,
    asset: null,
    amount: null,
    nonce_matched: null,
    final: null,
    sources: [],
    ...e,
  });
const accepts = (v: unknown) => ok(ChainPaymentResult, v);

describe("the payment nonce on the token response", () => {
  const token = { action_id: ACTION, execution_token: "t", expires_at: T, snapshot_hash: H };
  it("is optional, 0x and 64 lower-case hex, in a closed block", () => {
    expect(ok(ExecutionTokenResponse, token)).toBe(true);
    expect(ok(ExecutionTokenResponse, { ...token, x402: { nonce: NONCE } })).toBe(true);
    for (const nonce of [`0x${"0F".repeat(32)}`, "0f".repeat(32), `0x${"0f".repeat(31)}`, null])
      expect(ok(ExecutionTokenResponse, { ...token, x402: { nonce } }), String(nonce)).toBe(false);
    expect(ok(ExecutionTokenResponse, { ...token, x402: {} })).toBe(false);
    expect(ok(ExecutionTokenResponse, { ...token, x402: { nonce: NONCE, a: 1 } })).toBe(false);
  });
});

describe("a chain_payment result", () => {
  it("passes on a final, bound reading of two sources, on Base and on Solana", () => {
    expect(accepts(result("pass", {}))).toBe(true);
    expect(accepts(result("pass", solana))).toBe(true);
    const wide = { ...evidence.chain_specific, log_index: 120000 };
    expect(accepts(result("pass", { chain_specific: wide }))).toBe(true);
    const unread = {
      source: "operator-a",
      read: "unavailable",
      present: null,
      levyrail_in_s: null,
    };
    const base = { ...evidence.chain_specific, builder_codes: unread };
    expect(accepts(result("pass", { chain_specific: base }))).toBe(true);
    expect(accepts(result("pass", { chain_specific: { ...base, builder_codes: null } }))).toBe(
      true,
    );
  });

  it("refuses a pass that is not a final, bound, whole reading of two distinct sources", () => {
    for (const bad of [
      { reason: "unbound_transfer" },
      { failed: ["amount"] },
      { nonce_matched: false },
      { nonce_matched: null },
      { final: false },
      { final: null },
      { sources: sources.slice(0, 1) },
      { sources: [sources[0], { ...sources[1], label: "operator-a" }] },
      { sources: [sources[0], { ...sources[1], reading_sha256: null }] },
      { sources: [sources[0], { ...sources[1], reading_version: null }] },
      { block: null },
      { chain_specific: null },
      { payer: null },
      { payee: null },
      { asset: null },
      { amount: null },
      { amount: "0" },
    ])
      expect(accepts(result("pass", bad)), JSON.stringify(bad)).toBe(false);
  });

  it("holds the forms of its network's family", () => {
    for (const bad of [
      { payer: SOL_WALLET },
      { asset: SOL_USDC },
      { chain_specific: solana.chain_specific },
      { network: "cosmos:hub" },
      { ...solana, payee: PAY_TO },
      { ...solana, chain_specific: { ...evidence.chain_specific } },
    ])
      expect(accepts(result("pass", bad)), JSON.stringify(bad)).toBe(false);
  });

  it("fails only on a bound reading, naming what failed, each once", () => {
    for (const failed of [["payee"], ["amount"], ["payee", "amount"]])
      expect(accepts(result("fail", { failed })), failed.join()).toBe(true);
    const failedTx = {
      ...solana,
      failed: ["failed_transaction"],
      chain_specific: null,
      payee: null,
      amount: null,
    };
    expect(accepts(result("fail", failedTx))).toBe(true);
    for (const bad of [
      { failed: [] },
      { failed: ["payer"] },
      { failed: ["payee", "payee"] },
      { failed: ["payee"], reason: "split_payment" },
      { failed: ["payee"], sources: [] },
      { failed: ["payee"], final: null },
      { failed: ["payee"], nonce_matched: false },
      { failed: ["payee"], block: null },
      { failed: ["amount"], amount: null },
      { ...failedTx, failed: ["failed_transaction", "amount"] },
      { ...failedTx, ...evidence, failed: ["failed_transaction"] },
    ])
      expect(accepts(result("fail", bad)), JSON.stringify(bad)).toBe(false);
  });

  it("is unknown with each reason, also after a full reading, and names nothing failed", () => {
    expect([...CHAIN_PAYMENT_REASONS]).toEqual([
      "network_disabled",
      "no_sources",
      "source_unreachable",
      "source_unusable",
      "sources_disagree",
      "not_found",
      "unsupported_transaction_version",
      "unsupported_transaction",
      "pending_finality",
      "clock_anomaly",
      "unbound_transfer",
      "unsupported_signer",
      "unsupported_destination",
      "binding_unconfirmed",
      "refund_in_transaction",
      "split_payment",
      "multiple_matches",
      "finality_timeout",
      "recheck_limit",
    ]);
    for (const reason of CHAIN_PAYMENT_REASONS)
      expect(accepts(unknownOf(reason)), reason).toBe(true);
    expect(accepts(result("unknown", { ...solana, reason: "binding_unconfirmed" }))).toBe(true);
    expect(accepts(result("unknown", { reason: "pending_finality", final: false }))).toBe(true);
    expect(accepts(unknownOf("not_found", { transaction: "not-a-hash" }))).toBe(true);
    expect(accepts(result("unknown", { reason: null }))).toBe(false);
    expect(accepts(unknownOf("held"))).toBe(false);
    expect(accepts(unknownOf("sources_disagree", { failed: ["amount"] }))).toBe(false);
  });

  it("holds no URL, key or host: closed shapes and labels", () => {
    const one = (label: string) => [{ label, reading_version: 1, reading_sha256: H }];
    expect(accepts(unknownOf("source_unusable", { sources: one("operator-a") }))).toBe(true);
    for (const bad of [
      { sources: one("https://rpc.example.com/key") },
      { sources: one("abc123key.quiknode.pro") },
      { sources: one("Operator") },
      { sources: [{ ...one("a")[0], url: "https://x.example.com" }] },
      { sources: [...sources, { ...sources[0], label: "operator-c" }] },
      { url: "https://rpc.example.com/key" },
      { nonce: null },
    ])
      expect(accepts(unknownOf("source_unusable", bad)), JSON.stringify(bad)).toBe(false);
    for (const bad of [
      { chain_specific: { ...evidence.chain_specific, extra: 1 } },
      {
        chain_specific: {
          ...evidence.chain_specific,
          builder_codes: {
            source: "operator-a",
            read: "unavailable",
            present: false,
            levyrail_in_s: false,
          },
        },
      },
      {
        chain_specific: {
          ...evidence.chain_specific,
          builder_codes: { source: "operator-a", read: "ok", present: null, levyrail_in_s: null },
        },
      },
      {
        chain_specific: {
          ...evidence.chain_specific,
          builder_codes: { source: "operator-a", read: "ok", present: true, levyrail_in_s: null },
        },
      },
      {
        chain_specific: {
          ...evidence.chain_specific,
          builder_codes: {
            source: "operator-a",
            read: "unavailable",
            present: null,
            levyrail_in_s: true,
          },
        },
      },
      { chain_specific: { ...evidence.chain_specific, log_index: 2 ** 31 } },
      { payer: `0x${"A".repeat(40)}` },
      { amount: "01" },
      { amount: 1000000 },
      { block: { number: "1", hash: "h", slot: "1" } },
    ])
      expect(accepts(result("pass", bad)), JSON.stringify(bad)).toBe(false);
  });

  it("is an open set of reasons in the document, and a known check of the results union", () => {
    const doc = JSON.stringify(openapi);
    expect(doc.includes('"chain_payment"')).toBe(true);
    // the reasons are a plain string in the document, so a new one is not a breaking change
    expect(doc.includes('"binding_unconfirmed"')).toBe(false);
  });
});

const block = {
  wallet: WALLET,
  network: "eip155:8453",
  asset: USDC,
  pay_to: PAY_TO,
  resource: "https://api.example.com/data",
  amount: "1000000",
  amount_display: "1",
  asset_symbol: "USDC",
  limit: {
    max_per_payment: "1000000",
    max_per_day: null,
    max_per_month: null,
    left_today: null,
    left_this_month: null,
  },
  counted_day: "2026-12-18",
  state: "spent",
  reported: {
    network: "eip155:8453",
    asset: USDC,
    payer: WALLET,
    pay_to: PAY_TO,
    amount: "1000000",
    transaction: evidence.transaction,
  },
  mismatch: [],
  note: "not_sent_by_levyrail",
};

describe("the testnet flag of the receipt's x402 block", () => {
  it("is an optional boolean", () => {
    expect(ok(ReceiptX402, block)).toBe(true);
    expect(ok(ReceiptX402, { ...block, testnet: true })).toBe(true);
    expect(ok(ReceiptX402, { ...block, testnet: false })).toBe(true);
    expect(ok(ReceiptX402, { ...block, testnet: "true" })).toBe(false);
    expect(ok(ReceiptX402, { ...block, testnet: null })).toBe(false);
  });
});

const EVIDENCE: Record<string, string> = {
  NOT_CHECKED: "self_reported",
  VERIFIED: "verified",
  FAILED: "self_reported",
  UNKNOWN: "self_reported",
};
/** An x402 payment: a generic target, its one chain_payment with the result given. */
function receipt(type: string, planned: string[], results: object[], x402: object | null) {
  const outcomes = results.map((x) => (x as { result: string }).result);
  const status =
    results.length === 0
      ? "NOT_CHECKED"
      : outcomes.includes("fail")
        ? "FAILED"
        : outcomes.includes("unknown")
          ? "UNKNOWN"
          : "VERIFIED";
  const event = (seq: number, axis: string, from: string, to: string, source: string) => ({
    seq,
    axis,
    from,
    to,
    actor: {
      kind: source === "approval" ? "user" : "system",
      id: source === "approval" ? ID : null,
    },
    source,
    reason: null,
    occurred_at: T,
  });
  const zero = { state: "known", amount_micros: "0", basis: "customer_reported" };
  return {
    schema: "levyrail.receipt.v1",
    receipt_id: `rcpt_${ACTION}`,
    action_id: ACTION,
    workflow_id: null,
    type,
    execution_mode: "delegated",
    sandbox: false,
    evidence_level: EVIDENCE[status],
    target: { kind: "generic", host: "api.example.com", url: "https://api.example.com/data" },
    snapshot: {
      schema: "levyrail.action.v1",
      hash: H,
      content: {
        schema: "levyrail.action.v1",
        action_type: type,
        execution_mode: "delegated",
        org_id: ID,
        client_id: ID,
        agent_id: ID2,
        payload_schema: "levyrail.x402_payment.v1",
        payload: { summary: "x" },
        target: { host: "api.example.com", url: "https://api.example.com/data" },
        estimate: { amount_micros: "0", currency: "USD", basis: "customer_estimate" },
        expires_at: T2,
      },
    },
    policy: { version: 3, decision: "REQUIRE_APPROVAL", matched_rules: ["ask"], document_hash: H },
    authorization: {
      status: "AUTHORIZED",
      expires_at: T2,
      approval: {
        decision: "approve",
        snapshot_hash: H,
        approver: { user_id: ID, display_name: "Ada" },
        decided_at: T,
      },
    },
    execution: {
      status: "SUCCEEDED",
      closed_at: T,
      reconciliation_pending: false,
      manual_check_required: false,
      attempts: [],
      report: { outcome: "succeeded", late: false, external_action_id: "t", reported_at: T },
      token: { issued_at: T, expires_at: T2, state: "redeemed" },
    },
    verification: { status, planned_checks: planned, results },
    cost: {
      currency: "USD",
      lines: [
        {
          kind: "action",
          operation_id: ID,
          cost_status: "METERED",
          amount: zero,
          estimated: { ...zero, basis: "customer_estimate" },
          reserved: { state: "not_applicable", note: "settled" },
          metered: zero,
          reconciled: { state: "not_applicable", note: "no_billing_source" },
        },
      ],
      total: { state: "known", amount_micros: "0" },
    },
    events: [
      event(1, "authorization", "PENDING", "AUTHORIZED", "approval"),
      event(2, "execution", "NOT_STARTED", "DISPATCHING", "token"),
      event(3, "execution", "DISPATCHING", "SUCCEEDED", "report"),
      ...(status === "NOT_CHECKED"
        ? []
        : [event(4, "verification", "NOT_CHECKED", status, "verifier")]),
    ],
    x402,
  };
}
const parses = (v: unknown) => ActionReceiptV1.safeParse(v).success;
const PASS = result("pass", {});

describe("a chain_payment on the receipt of an x402 payment", () => {
  it("is the one check an x402 payment plans, and a pass of what was approved verifies it", () => {
    expect(parses(receipt("x402.payment", [], [], block))).toBe(true);
    expect(parses(receipt("x402.payment", ["chain_payment"], [PASS], block))).toBe(true);
  });

  it("is refused on another type, on another network, or for another transfer", () => {
    expect(parses(receipt("x402.payment", ["http_check"], [], block))).toBe(false);
    expect(parses(receipt("x402.payment", ["chain_payment", "http_check"], [PASS], block))).toBe(
      false,
    );
    const unknown = unknownOf("pending_finality");
    expect(parses(receipt("x402.payment", ["chain_payment"], [unknown], block))).toBe(true);
    expect(parses(receipt("custom.pay", [], [unknown], null))).toBe(false);
    expect(parses(receipt("x402.payment", ["chain_payment"], [PASS], null))).toBe(false);
    for (const over of [
      { network: "eip155:84532" },
      { payer: PAY_TO },
      { payee: WALLET },
      { asset: `0x${"3".repeat(40)}` },
      { amount: "1000001" },
    ])
      expect(
        parses(receipt("x402.payment", ["chain_payment"], [result("pass", over)], block)),
        JSON.stringify(over),
      ).toBe(false);
  });

  it("fails only on a transfer of the approved wallet that shows the difference it names", () => {
    const failOf = (over: object) =>
      parses(receipt("x402.payment", ["chain_payment"], [result("fail", over)], block));
    expect(failOf({ failed: ["amount"], amount: "1000001" })).toBe(true);
    expect(failOf({ failed: ["payee"], payee: `0x${"3".repeat(40)}` })).toBe(true);
    for (const bad of [
      { failed: ["amount"] },
      { failed: ["payee"] },
      { failed: ["payee"], payee: `0x${"3".repeat(40)}`, amount: "1000001" },
      { failed: ["amount"], amount: "1000001", payer: `0x${"4".repeat(40)}` },
    ])
      expect(failOf(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe("a test-network payment is never signed, and says so (review S1)", () => {
  it("has its own unsigned reason, on a test-network x402 receipt only, never public", () => {
    const unsigned = (x402: object | null, type = "x402.payment") => ({
      ...receipt(type, [], [], x402),
      signatures: [],
      unsigned_reason: "test_network",
    });
    expect(UnsignedReason.safeParse("test_network").success).toBe(true);
    expect(PublicUnsignedReason.safeParse("test_network").success).toBe(false);
    expect(parses(unsigned({ ...block, testnet: true }))).toBe(true);
    expect(parses(unsigned({ ...block, testnet: false }))).toBe(false);
    expect(parses(unsigned(block))).toBe(false);
    expect(parses(unsigned(null, "custom.pay"))).toBe(false);
  });
});

describe("a succeeded report that names no transaction (review S4, ADR-019a §3a.9)", () => {
  const none = unknownOf("not_found", { transaction: null });
  const noReport = { ...block, reported: null };
  it("ends unknown not_found with nothing read", () => {
    expect(accepts(none)).toBe(true);
    expect(accepts(unknownOf("pending_finality", { transaction: null }))).toBe(false);
    expect(accepts({ ...PASS, evidence: { ...PASS.evidence, transaction: null } })).toBe(false);
    for (const over of [
      { block: { number: "1", hash: "h" } },
      { final: false },
      { nonce_matched: false },
      { sources: sources.slice(0, 1) },
    ])
      expect(
        accepts(unknownOf("not_found", { transaction: null, ...over })),
        JSON.stringify(over),
      ).toBe(false);
  });
  it("is the receipt's case exactly when there is no report", () => {
    expect(parses(receipt("x402.payment", ["chain_payment"], [none], noReport))).toBe(true);
    expect(parses(receipt("x402.payment", ["chain_payment"], [none], block))).toBe(false);
    const read = unknownOf("not_found");
    expect(parses(receipt("x402.payment", ["chain_payment"], [read], noReport))).toBe(false);
  });
});

describe("the Solana block and its recent blockhash (ADR-019a §3a.6, C4 7753774526)", () => {
  const BLOCKHASH = "H".repeat(44);
  const sol = {
    ...solana,
    block: { number: "300000000", hash: null },
    chain_specific: { family: "solana", outer: 2, inner: null, recent_blockhash: BLOCKHASH },
  };

  it("has the slot as the block, no block hash, and the recent blockhash beside the transfer", () => {
    expect(accepts(result("pass", sol))).toBe(true);
    const inner = { ...sol.chain_specific, inner: 0 };
    expect(accepts(result("pass", { ...sol, chain_specific: inner }))).toBe(true);
    expect(accepts(result("unknown", { ...sol, reason: "binding_unconfirmed" }))).toBe(true);
  });

  it("refuses a block hash on Solana and a block without one on Base", () => {
    expect(
      accepts(result("pass", { ...sol, block: { number: "300000000", hash: BLOCKHASH } })),
    ).toBe(false);
    expect(accepts(result("pass", { block: { number: "24000000", hash: null } }))).toBe(false);
    expect(accepts(result("pass", {}))).toBe(true);
  });

  it("requires the recent blockhash, in base58 form, and nothing else", () => {
    const without = Object.fromEntries(
      Object.entries(sol.chain_specific).filter(([k]) => k !== "recent_blockhash"),
    );
    for (const chain_specific of [
      without,
      { ...sol.chain_specific, recent_blockhash: null },
      { ...sol.chain_specific, recent_blockhash: `0x${"cd".repeat(32)}` },
      { ...sol.chain_specific, recent_blockhash: "0".repeat(44) },
      { ...sol.chain_specific, recent_blockhash: "H".repeat(31) },
      { ...sol.chain_specific, recent_blockhash: BLOCKHASH, blockhash: BLOCKHASH },
    ])
      expect(
        accepts(result("pass", { ...sol, chain_specific })),
        JSON.stringify(chain_specific),
      ).toBe(false);
  });
});

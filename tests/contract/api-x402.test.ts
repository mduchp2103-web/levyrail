// x402 payments and wallet limits (ADR-009; docs/api-spec-v1.md §4.14): the report block, the
// receipt block, the limit routes and the three problems. Every negative case changes one part of
// a valid example. An atomic amount is a canonical string: never a JSON number.
import { describe, expect, it } from "vitest";
import {
  AtomicAmount,
  ReceiptX402,
  ReportResultRequest,
  SetWalletLimitRequest,
  WalletLimit,
  WalletLimitList,
  X402Report,
} from "../../packages/contracts/src/api/index.js";
import { PROBLEMS, Problem, problem } from "../../packages/contracts/src/problem.js";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown): boolean =>
  schema.safeParse(v).success;

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const WALLET = "0x1111111111111111111111111111111111111111";
const PAY_TO = "0x2222222222222222222222222222222222222222";
const TX = `0x${"ab".repeat(32)}`;

const report = {
  network: "eip155:8453",
  asset: USDC,
  payer: WALLET,
  pay_to: PAY_TO,
  amount: "1250000",
  transaction: TX,
};
const block = {
  wallet: WALLET,
  network: "eip155:8453",
  asset: USDC,
  pay_to: PAY_TO,
  resource: "https://api.example.com/data",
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
const limits = {
  network: "eip155:8453",
  asset: USDC,
  wallet: WALLET,
  max_per_payment: "5000000",
  max_per_day: "20000000",
  max_per_month: null,
  allowed_recipients: [PAY_TO],
  if_version: 3, // ADR-009a §2.2 (#1075): the version the save was made from
};

describe("an atomic amount", () => {
  it("is a canonical unsigned decimal string of at most 78 digits, never a number", () => {
    for (const good of ["0", "1", "1250000", "9".repeat(78)])
      expect(ok(AtomicAmount, good), good).toBe(true);
    for (const bad of ["", "01", "-1", "1.5", "1e6", " 1", "9".repeat(79), 5, null])
      expect(ok(AtomicAmount, bad), String(bad)).toBe(false);
  });
});

describe("the report of a payment", () => {
  it("is a closed block checked for form only: an asset Levyrail does not list is still stored", () => {
    expect(ok(X402Report, report)).toBe(true);
    expect(ok(X402Report, { ...report, asset: "0x" + "c".repeat(40), network: "eip155:1" })).toBe(
      true,
    );
    expect(ok(X402Report, { ...report, payer: WALLET.toUpperCase().replace("0X", "0x") })).toBe(
      true,
    );
    for (const bad of [
      { amount: 1250000 },
      { amount: "1.25" },
      { asset: "USDC" },
      { payer: "0x12" },
      { pay_to: "not an address" },
      { network: "base" },
      { transaction: "" },
      { transaction: "has space" },
      { extra: 1 },
      { org_id: "x" },
    ])
      expect(ok(X402Report, { ...report, ...bad }), JSON.stringify(bad)).toBe(false);
    for (const field of Object.keys(report))
      expect(
        ok(X402Report, Object.fromEntries(Object.entries(report).filter(([k]) => k !== field))),
        `without ${field}`,
      ).toBe(false);
  });
  it("rides on the result report as an optional member", () => {
    const base = { execution_token: "t", outcome: "succeeded", cost: { state: "unknown" } };
    expect(ok(ReportResultRequest, base)).toBe(true);
    expect(ok(ReportResultRequest, { ...base, x402: report })).toBe(true);
    expect(ok(ReportResultRequest, { ...base, x402: { ...report, amount: 1 } })).toBe(false);
  });
});

describe("the x402 block of a receipt", () => {
  it("shows the payment, the limit that applied and what was reported", () => {
    expect(ok(ReceiptX402, block)).toBe(true);
    expect(
      ok(ReceiptX402, {
        ...block,
        state: "spent",
        reported: { ...report, amount: "1300000" },
        mismatch: ["amount"],
      }),
    ).toBe(true);
  });
  it("keeps every amount a string and every address lower-case", () => {
    for (const bad of [
      { amount: 1250000 },
      { amount_display: 1.25 },
      { amount_display: "1,25" },
      { wallet: WALLET.replace("1", "A") },
      { pay_to: "0xABCDEFABCDEFABCDEFABCDEFABCDEFABCDEFABCD" },
      { state: "paid" },
      { counted_day: "2026-12-10T00:00:00Z" },
      { resource: "http://api.example.com/data" },
      { limit: { ...block.limit, max_per_day: 20000000 } },
      { limit: { ...block.limit, left_today: undefined } },
      { reported: { ...report, payer: "0xABCDEFABCDEFABCDEFABCDEFABCDEFABCDEFABCD" } },
      { mismatch: Array.from({ length: 9 }, () => "amount") },
      { extra: 1 },
    ])
      expect(ok(ReceiptX402, { ...block, ...bad }), JSON.stringify(bad)).toBe(false);
  });
  it("is complete: none of its parts may be left out", () => {
    for (const field of Object.keys(block))
      expect(
        ok(ReceiptX402, Object.fromEntries(Object.entries(block).filter(([k]) => k !== field))),
        `without ${field}`,
      ).toBe(false);
  });
});

describe("the limits of a wallet", () => {
  it("are set as a whole object, null meaning no limit of that kind", () => {
    expect(ok(SetWalletLimitRequest, limits)).toBe(true);
    expect(
      ok(SetWalletLimitRequest, {
        ...limits,
        max_per_payment: null,
        max_per_day: null,
        allowed_recipients: null,
      }),
    ).toBe(true);
    expect(ok(SetWalletLimitRequest, { ...limits, max_per_payment: "0", max_per_day: "0" })).toBe(
      true,
    ); // zero closes a wallet: a row is never deleted
    for (const field of Object.keys(limits))
      expect(
        ok(
          SetWalletLimitRequest,
          Object.fromEntries(Object.entries(limits).filter(([k]) => k !== field)),
        ),
        `without ${field}`,
      ).toBe(false);
  });
  it("refuses a number, a bad address, a duplicate or a long recipient list, and a tenant", () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => `0x${i.toString(16).padStart(40, "0")}`);
    expect(ok(SetWalletLimitRequest, { ...limits, allowed_recipients: many(100) })).toBe(true);
    for (const bad of [
      { max_per_day: 20000000 },
      { max_per_day: "-1" },
      { wallet: "0x12" },
      { allowed_recipients: [PAY_TO, PAY_TO.toUpperCase().replace("0X", "0x")] },
      { allowed_recipients: many(101) },
      { allowed_recipients: ["nope"] },
      { org_id: "x" },
      { extra: 1 },
    ])
      expect(ok(SetWalletLimitRequest, { ...limits, ...bad }), JSON.stringify(bad)).toBe(false);
  });
  it("are read with their totals, at most 100 wallets, addresses lower-case", () => {
    const wallet = {
      // `if_version` is a request field, not a row's (ADR-009a)
      ...Object.fromEntries(Object.entries(limits).filter(([k]) => k !== "if_version")),
      version: 4,
      totals: {
        held_today: "1250000",
        spent_today: "0",
        held_this_month: "1250000",
        spent_this_month: "3000000",
      },
      updated_at: "2026-12-10T10:00:00Z",
    };
    expect(ok(WalletLimit, wallet)).toBe(true);
    expect(ok(WalletLimitList, { data: [wallet], more: false })).toBe(true);
    expect(
      ok(WalletLimitList, { data: Array.from({ length: 101 }, () => wallet), more: false }),
    ).toBe(false);
    for (const bad of [
      { totals: { ...wallet.totals, held_today: 1 } },
      { totals: { held_today: "0" } },
      { wallet: WALLET.replace("1", "A") },
      { updated_at: "yesterday" },
    ])
      expect(ok(WalletLimit, { ...wallet, ...bad }), JSON.stringify(bad)).toBe(false);
  });

  it("the wallet list may carry the closed list of assets: exact fields, absent from an older server", () => {
    const usdc = {
      network: "eip155:8453",
      asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      symbol: "USDC",
      decimals: 6,
      testnet: false,
    };
    expect(ok(WalletLimitList, { data: [], more: false, assets: [usdc] })).toBe(true);
    expect(ok(WalletLimitList, { data: [], more: false, assets: [] })).toBe(true);
    expect(ok(WalletLimitList, { data: [], more: false })).toBe(true);
    for (const bad of [
      { asset: usdc.asset.toUpperCase().replace("0X", "0x") },
      { decimals: 6.5 },
      { decimals: 37 },
      { decimals: "6" },
      { symbol: "US DC" },
      { testnet: "no" },
      { network: "base" },
      { extra: 1 },
    ])
      expect(
        ok(WalletLimitList, { data: [], more: false, assets: [{ ...usdc, ...bad }] }),
        JSON.stringify(bad),
      ).toBe(false);
    const noTestnet: Partial<typeof usdc> = { ...usdc };
    delete noTestnet.testnet;
    expect(ok(WalletLimitList, { data: [], more: false, assets: [noTestnet] })).toBe(false);
    expect(ok(WalletLimitList, { data: [], more: false, assets: null })).toBe(false);
  });
});

describe("the three wallet problems", () => {
  it("are 409, not retryable, like budget_exceeded", () => {
    for (const code of [
      "wallet_not_registered",
      "wallet_recipient_not_allowed",
      "wallet_limit_exceeded",
    ] as const)
      expect(PROBLEMS[code], code).toMatchObject({ status: 409, retryable: false });
    expect(PROBLEMS.budget_exceeded.status).toBe(409);
  });
  it("carry `limit`, and `held` for a day or a month, on a wallet_limit_exceeded only", () => {
    expect(ok(Problem, problem("wallet_limit_exceeded", { limit: "per_payment" }))).toBe(true);
    expect(
      ok(Problem, problem("wallet_limit_exceeded", { limit: "per_day", held: "1250000" })),
    ).toBe(true);
    expect(ok(Problem, problem("wallet_limit_exceeded", { limit: "per_month", held: "0" }))).toBe(
      true,
    );
    for (const bad of [
      problem("wallet_limit_exceeded", { limit: "per_payment", held: "1" }), // a payment has no held
      problem("wallet_limit_exceeded", { held: "1" }), // held without a limit
      problem("wallet_limit_exceeded", { limit: "per_day", held: "1.5" }),
      problem("wallet_not_registered", { limit: "per_day" }),
      problem("wallet_recipient_not_allowed", { held: "1" }),
      problem("budget_exceeded", { limit: "per_day" }),
      { ...problem("wallet_limit_exceeded", { limit: "per_day" }), limit: "per_year" },
      { ...problem("wallet_limit_exceeded", { limit: "per_day" }), held: 5 },
    ])
      expect(ok(Problem, bad), JSON.stringify(bad)).toBe(false);
  });
});

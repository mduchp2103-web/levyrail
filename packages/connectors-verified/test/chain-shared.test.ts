// The chain-neutral judge of `chain_payment` (ADR-019a §2, §3a; spec §4.14a): every step of the
// precedence of §3a.5 on both families, the nonce encodings, the transaction-id forms, and the
// evidence of each judgement checked against the contract's `ChainPaymentResult`.
import { ChainPaymentResult } from "@levyrail/contracts/api";
import { describe, expect, it } from "vitest";
import {
  type ChainReading,
  type ChainTransfer,
  type JudgeInput,
  type SourceAnswer,
  evidenceOf,
  judge,
  solanaListedDecimals,
  nonceEncodings,
  readingDigest,
  transactionIdOf,
} from "../src/chain/shared.js";

const WALLET = `0x${"1".repeat(40)}`;
const PAY_TO = `0x${"2".repeat(40)}`;
const OTHER = `0x${"3".repeat(40)}`;
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const NONCE = `0x${"0f".repeat(32)}`;
const TX = `0x${"ab".repeat(32)}`;
const NONCE_AT = Date.parse("2026-12-18T10:00:00Z");
const T = "2026-12-18T10:00:30Z";

const SOL_W = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SOL_P = "8WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const ATA_W = "7WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const ATA_P = "6WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const ATA_X = "5WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SOL_X = "4WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_TX = "5".repeat(87) + "1";

const evm = (over: Partial<ChainTransfer> = {}): ChainTransfer => ({
  from: WALLET,
  to: PAY_TO,
  from_owner: WALLET,
  to_owner: PAY_TO,
  amount: "1000000",
  bound: true,
  position: { family: "evm", log_index: 7 },
  ...over,
});
const sol = (over: Partial<ChainTransfer> = {}): ChainTransfer => ({
  from: ATA_W,
  to: ATA_P,
  from_owner: SOL_W,
  to_owner: SOL_P,
  amount: "1000000",
  bound: true,
  position: { family: "solana", outer: 2, inner: null },
  ...over,
});
const reading = (family: "evm" | "solana", over: Partial<ChainReading> = {}): ChainReading => ({
  version: 1,
  family,
  network: family === "evm" ? "eip155:8453" : "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  asset: family === "evm" ? USDC : SOL_USDC,
  transaction: family === "evm" ? TX : SOL_TX,
  payer_account: family === "evm" ? WALLET : ATA_W,
  payee_account: family === "evm" ? PAY_TO : ATA_P,
  succeeded: true,
  final: true,
  block: {
    number: "24000000",
    hash: family === "evm" ? `0x${"cd".repeat(32)}` : "H".repeat(44),
    time: NONCE_AT / 1000 + 4,
  },
  failed_binds: false,
  transfers: [family === "evm" ? evm() : sol()],
  facts: [],
  ...over,
});
const both = (r: ChainReading): SourceAnswer[] => [
  { label: "operator-a", kind: "reading", reading: r },
  { label: "operator-b", kind: "reading", reading: r },
];
const base = (answers: SourceAnswer[], over: Partial<JudgeInput> = {}): JudgeInput => ({
  approved: {
    network: "eip155:8453",
    wallet: WALLET,
    pay_to: PAY_TO,
    asset: USDC,
    amount: "1000000",
    nonce: NONCE,
    nonce_at_ms: NONCE_AT,
  },
  accounts: { payer: WALLET, payee: PAY_TO },
  transaction: TX,
  network_enabled: true,
  solana_fallback: true,
  answers,
  ...over,
});
const solana = (answers: SourceAnswer[], over: Partial<JudgeInput> = {}): JudgeInput =>
  base(answers, {
    approved: {
      network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      wallet: SOL_W,
      pay_to: SOL_P,
      asset: SOL_USDC,
      amount: "1000000",
      nonce: NONCE,
      nonce_at_ms: NONCE_AT,
    },
    accounts: { payer: ATA_W, payee: ATA_P },
    transaction: SOL_TX,
    solana_fallback: false,
    ...over,
  });
const notFound = (label: string): SourceAnswer => ({ label, kind: "not_found" });
/** The judgement, and its evidence checked against the contract. */
const judged = (input: JudgeInput) => {
  const j = judge(input);
  const evidence = evidenceOf(input, j, T);
  if (evidence === null) throw new Error("no evidence for a well-formed approval");
  const parsed = ChainPaymentResult.safeParse({
    result_id: "01900000-0000-7000-8000-0000000000c1",
    check: "chain_payment",
    result: j.result,
    checked_at: T,
    evidence,
  });
  expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  // a reason and a failed list never come together, and a pass carries neither
  expect(j.reason === null || j.failed.length === 0).toBe(true);
  if (j.result === "pass") expect([j.reason, j.failed]).toEqual([null, []]);
  // a verdict always ends the check
  if (j.result !== "unknown") expect(j.terminal).toBe(true);
  return { j, evidence };
};
const run = (input: JudgeInput) => {
  const { j } = judged(input);
  return [j.result, j.reason ?? j.failed.join("+")];
};
/** The evidence of a judgement, already checked against the contract. */
const ev = (input: JudgeInput) => judged(input).evidence;

describe("the nonce and the transaction id", () => {
  it("encodes one nonce two ways, and refuses another form", () => {
    expect(nonceEncodings(NONCE)).toEqual({ eip3009: NONCE, memo: "0f".repeat(32) });
    expect(() => nonceEncodings("0f".repeat(32))).toThrow();
    expect(() => nonceEncodings(NONCE.toUpperCase())).toThrow();
  });
  it("takes a Base hash lower-cased and a Solana signature of 64 bytes, nothing else", () => {
    expect(transactionIdOf("eip155:8453", TX.toUpperCase().replace("0X", "0x"))).toBe(TX);
    expect(transactionIdOf("eip155:8453", TX.slice(0, 64))).toBeNull();
    expect(transactionIdOf("solana:x", SOL_TX)).toBe(SOL_TX);
    expect(transactionIdOf("solana:x", "5".repeat(40))).toBeNull();
    expect(transactionIdOf("solana:x", "0".repeat(88))).toBeNull();
    expect(transactionIdOf("cosmos:hub", TX)).toBeNull();
  });
});

describe("the precedence of ADR-019a §3a.5", () => {
  const ok = reading("evm");
  it("passes on a final, bound transfer of what was approved, on two agreeing sources", () => {
    expect(run(base(both(ok)))).toEqual(["pass", ""]);
    expect(run(solana(both(reading("solana"))))).toEqual(["pass", ""]);
  });

  it("ends early on the switch, the sources and the id", () => {
    expect(run(base(both(ok), { network_enabled: false }))).toEqual([
      "unknown",
      "network_disabled",
    ]);
    expect(run(base(both(ok).slice(0, 1)))).toEqual(["unknown", "no_sources"]);
    const same = both(ok).map((a) => ({ ...a, label: "operator-a" }));
    expect(run(base(same))).toEqual(["unknown", "source_unusable"]);
    expect(run(base(both(ok), { transaction: "nope" }))).toEqual(["unknown", "not_found"]);
    const [a] = both(ok);
    if (a === undefined) throw new Error("fixture");
    expect(run(base([a, { label: "operator-b", kind: "unreachable" }]))).toEqual([
      "unknown",
      "source_unreachable",
    ]);
    expect(
      run(
        base([
          { label: "operator-a", kind: "unreachable" },
          { label: "operator-b", kind: "unusable" },
        ]),
      ),
    ).toEqual(["unknown", "source_unreachable"]);
    expect(run(base([a, { label: "operator-b", kind: "unusable" }]))).toEqual([
      "unknown",
      "source_unusable",
    ]);
    expect(run(base([a, { label: "operator-b", kind: "not_found" }]))).toEqual([
      "unknown",
      "sources_disagree",
    ]);
    expect(
      run(
        base([
          { label: "operator-a", kind: "not_found" },
          { label: "operator-b", kind: "not_found" },
        ]),
      ),
    ).toEqual(["unknown", "not_found"]);
    const other = { ...ok, block: { ...ok.block, hash: `0x${"ee".repeat(32)}` } };
    expect(run(base([a, { label: "operator-b", kind: "reading", reading: other }]))).toEqual([
      "unknown",
      "sources_disagree",
    ]);
    const hidden = {
      ...ok,
      transfers: [
        ...ok.transfers,
        evm({
          from: PAY_TO,
          to: WALLET,
          from_owner: PAY_TO,
          to_owner: WALLET,
          bound: false,
          position: { family: "evm", log_index: 9 },
        }),
      ],
    };
    expect(run(base([a, { label: "operator-b", kind: "reading", reading: hidden }]))).toEqual([
      "unknown",
      "sources_disagree",
    ]);
    expect(run(base(both({ ...ok, version: 2 })))).toEqual(["unknown", "source_unusable"]);
    expect(run(base(both(reading("solana"))))).toEqual(["unknown", "source_unusable"]);
  });

  it("ends on the facts of the transaction, finality and the clock", () => {
    expect(run(base(both({ ...ok, facts: ["unsupported_transaction_version"] })))).toEqual([
      "unknown",
      "unsupported_transaction_version",
    ]);
    expect(
      run(base(both({ ...ok, facts: ["unsupported_transaction", "unsupported_signer"] }))),
    ).toEqual(["unknown", "unsupported_transaction"]);
    expect(run(base(both({ ...ok, final: false })))).toEqual(["unknown", "pending_finality"]);
    const early = (s: number) => ({ ...ok, block: { ...ok.block, time: NONCE_AT / 1000 - s } });
    expect(run(base(both(early(60))))).toEqual(["pass", ""]);
    expect(run(base(both(early(61))))).toEqual(["unknown", "clock_anomaly"]);
  });

  it("is unbound without a bound transfer, and a reverted Base transaction never binds", () => {
    expect(run(base(both({ ...ok, transfers: [evm({ bound: false })] })))).toEqual([
      "unknown",
      "unbound_transfer",
    ]);
    expect(run(base(both({ ...ok, transfers: [] })))).toEqual(["unknown", "unbound_transfer"]);
    expect(run(base(both({ ...ok, succeeded: false, failed_binds: true })))).toEqual([
      "unknown",
      "unbound_transfer",
    ]);
  });

  it("fails a failed Solana transaction whose binding binds, and holds it under the fallback", () => {
    const failed = reading("solana", { succeeded: false, failed_binds: true, transfers: [] });
    expect(run(solana(both(failed)))).toEqual(["fail", "failed_transaction"]);
    expect(run(solana(both({ ...failed, failed_binds: false })))).toEqual([
      "unknown",
      "unbound_transfer",
    ]);
    expect(run(solana(both(failed), { solana_fallback: true }))).toEqual([
      "unknown",
      "binding_unconfirmed",
    ]);
  });

  it("ends on an unsupported signer or destination before any verdict", () => {
    expect(run(solana(both(reading("solana", { facts: ["unsupported_signer"] }))))).toEqual([
      "unknown",
      "unsupported_signer",
    ]);
    expect(run(solana(both(reading("solana", { facts: ["unsupported_destination"] }))))).toEqual([
      "unknown",
      "unsupported_destination",
    ]);
  });

  it("finds a refund, a split, two matches, and the payee paid by another route", () => {
    const refund = evm({
      from: PAY_TO,
      to: WALLET,
      from_owner: PAY_TO,
      to_owner: WALLET,
      bound: false,
      position: { family: "evm", log_index: 11 },
    });
    expect(run(base(both({ ...ok, transfers: [evm(), refund] })))).toEqual([
      "unknown",
      "refund_in_transaction",
    ]);
    const leg = evm({
      to: OTHER,
      to_owner: OTHER,
      bound: false,
      position: { family: "evm", log_index: 9 },
    });
    expect(run(base(both({ ...ok, transfers: [evm(), leg] })))).toEqual([
      "unknown",
      "split_payment",
    ]);
    const solLeg = sol({
      to: ATA_X,
      to_owner: SOL_X,
      position: { family: "solana", outer: 3, inner: null },
    });
    expect(run(solana(both(reading("solana", { transfers: [sol(), solLeg] }))))).toEqual([
      "unknown",
      "split_payment",
    ]);
    expect(
      run(
        solana(
          both(
            reading("solana", {
              transfers: [sol(), sol({ position: { family: "solana", outer: 3, inner: null } })],
            }),
          ),
        ),
      ),
    ).toEqual(["unknown", "multiple_matches"]);
    const via = sol({
      from: ATA_X,
      from_owner: SOL_X,
      bound: false,
      position: { family: "solana", outer: 4, inner: null },
    });
    const out = sol({ to: ATA_X, to_owner: SOL_X });
    expect(run(solana(both(reading("solana", { transfers: [out, via] }))))).toEqual([
      "unknown",
      "unsupported_transaction",
    ]);
  });

  it("fails on the payee or the amount, the same way on both chains", () => {
    expect(run(base(both({ ...ok, transfers: [evm({ amount: "1000001" })] })))).toEqual([
      "fail",
      "amount",
    ]);
    expect(run(base(both({ ...ok, transfers: [evm({ to: OTHER, to_owner: OTHER })] })))).toEqual([
      "fail",
      "payee",
    ]);
    expect(
      run(base(both({ ...ok, transfers: [evm({ to: OTHER, to_owner: OTHER, amount: "5" })] }))),
    ).toEqual(["fail", "payee+amount"]);
    expect(
      run(solana(both(reading("solana", { transfers: [sol({ to: ATA_X, to_owner: SOL_X })] })))),
    ).toEqual(["fail", "payee"]);
    expect(
      run(solana(both(reading("solana", { transfers: [sol({ amount: "999999" })] })))),
    ).toEqual(["fail", "amount"]);
  });

  it("holds every Solana result that rests on the binding while the fallback holds", () => {
    const held = (r: ChainReading) => run(solana(both(r), { solana_fallback: true }));
    expect(held(reading("solana"))).toEqual(["unknown", "binding_unconfirmed"]);
    expect(held(reading("solana", { transfers: [sol({ amount: "1" })] }))).toEqual([
      "unknown",
      "binding_unconfirmed",
    ]);
    expect(
      held(
        reading("solana", {
          transfers: [
            sol(),
            sol({
              from: ATA_P,
              from_owner: SOL_P,
              to: ATA_W,
              to_owner: SOL_W,
              bound: false,
              position: { family: "solana", outer: 3, inner: null },
            }),
          ],
        }),
      ),
    ).toEqual(["unknown", "binding_unconfirmed"]);
    // what does not rest on the binding is unchanged
    expect(held(reading("solana", { final: false }))).toEqual(["unknown", "pending_finality"]);
    expect(held(reading("solana", { transfers: [sol({ bound: false })] }))).toEqual([
      "unknown",
      "unbound_transfer",
    ]);
    // Base is never held
    expect(run(base(both(ok), { solana_fallback: true }))).toEqual(["pass", ""]);
  });
});

describe("the evidence", () => {
  it("names the sources by label, version and digest, the transfer's owners, and no URL", () => {
    const input = solana(both(reading("solana")));
    const e = ev(input);
    expect(e.payer).toBe(SOL_W);
    expect(e.payee).toBe(SOL_P);
    expect(e.chain_specific).toEqual({
      family: "solana",
      outer: 2,
      inner: null,
      recent_blockhash: "H".repeat(44),
    });
    expect(e.sources).toEqual([
      { label: "operator-a", reading_version: 1, reading_sha256: readingDigest(reading("solana")) },
      { label: "operator-b", reading_version: 1, reading_sha256: readingDigest(reading("solana")) },
    ]);
    expect(JSON.stringify(e)).not.toMatch(/https?:/);
  });
  it("lower-cases a Base hash, and keeps a malformed id as reported", () => {
    const upper = base(both(reading("evm")), { transaction: `0x${"AB".repeat(32)}` });
    expect(ev(upper).transaction).toBe(TX);
    const bad = base(both(reading("evm")), { transaction: "nope" });
    expect(ev(bad).transaction).toBe("nope");
  });
});

describe("the review of the judge (red before, green after)", () => {
  const ok = reading("evm");
  const at = (i: number) => ({ family: "evm" as const, log_index: i });
  const sat = (outer: number, inner: number | null = null) => ({
    family: "solana" as const,
    outer,
    inner,
  });

  it("splits on any unbound transfer from the wallet next to a bound one (B1)", () => {
    const twice = [evm(), evm({ bound: false, position: at(9) })];
    expect(run(base(both({ ...ok, transfers: twice })))).toEqual(["unknown", "split_payment"]);
    const z = `0x${"4".repeat(40)}`;
    const away = evm({ to: OTHER, to_owner: OTHER });
    const legZ = evm({ to: z, to_owner: z, bound: false, position: at(9) });
    expect(run(base(both({ ...ok, transfers: [away, legZ] })))).toEqual([
      "unknown",
      "split_payment",
    ]);
    const legP = evm({ bound: false, position: at(9) });
    expect(run(base(both({ ...ok, transfers: [away, legP] })))).toEqual([
      "unknown",
      "split_payment",
    ]);
  });

  it("never judges a reading of other accounts, another chain or another asset (B2)", () => {
    const o = `0x${"5".repeat(40)}`;
    const z = `0x${"6".repeat(40)}`;
    const stranger = {
      ...ok,
      payer_account: o,
      payee_account: z,
      transfers: [evm({ from: o, from_owner: o, to: z, to_owner: z })],
    };
    expect(run(base(both(stranger)))).toEqual(["unknown", "source_unusable"]);
    expect(run(base(both({ ...ok, network: "eip155:1" })))).toEqual(["unknown", "source_unusable"]);
    expect(run(base(both({ ...ok, asset: OTHER })))).toEqual(["unknown", "source_unusable"]);
    // a bound transfer that is not from the payer's account is paid from elsewhere
    const notPayer = { ...ok, transfers: [evm({ from: OTHER, from_owner: OTHER })] };
    expect(run(base(both(notPayer)))).toEqual(["unknown", "unsupported_transaction"]);
    // Solana: ATA(p) or ATA(w) owned by someone else in a succeeded transaction is a fact of the
    // transaction, terminal (ADR-019a §3a.3): it takes no re-check slot
    const solOwner = reading("solana", { transfers: [sol({ to_owner: SOL_X })] });
    expect(run(solana(both(solOwner)))).toEqual(["unknown", "unsupported_transaction"]);
    expect(judge(solana(both(solOwner))).terminal).toBe(true);
    const solFrom = reading("solana", { transfers: [sol({ from_owner: SOL_X })] });
    expect(run(solana(both(solFrom)))).toEqual(["unknown", "unsupported_transaction"]);
    expect(judge(solana(both(solFrom))).terminal).toBe(true);
    // another token account of the payee is not followed: never a fail
    const side = reading("solana", { transfers: [sol({ to: ATA_X, to_owner: SOL_P })] });
    expect(run(solana(both(side)))).toEqual(["unknown", "unsupported_destination"]);
    // the evidence's asset is the one read
    const input = base(both(ok));
    expect(ev(input).asset).toBe(USDC);
  });

  it("judges only canonical integer amounts, and never passes on zero (B3)", () => {
    for (const amount of ["01000000", "0xf4240", "", "abc", "1e6", " 1000000", "-1"])
      expect(run(base(both({ ...ok, transfers: [evm({ amount })] })))).toEqual([
        "unknown",
        "unsupported_transaction",
      ]);
    const zero = base(both({ ...ok, transfers: [evm({ amount: "0" })] }));
    expect(run({ ...zero, approved: { ...zero.approved, amount: "0" } })).toEqual([
      "unknown",
      "unsupported_transaction",
    ]);
  });

  it("puts paid-from-elsewhere at step 8 and the label check before the id (S1)", () => {
    const via = evm({ from: OTHER, from_owner: OTHER, bound: false, position: at(9) });
    const away = evm({ to: OTHER, to_owner: OTHER });
    expect(run(base(both({ ...ok, final: false, transfers: [away, via] })))).toEqual([
      "unknown",
      "unsupported_transaction",
    ]);
    expect(
      run(base(both({ ...ok, facts: ["unsupported_signer"], transfers: [away, via] }))),
    ).toEqual(["unknown", "unsupported_transaction"]);
    expect(run(base(both({ ...ok, transfers: [via] })))).toEqual([
      "unknown",
      "unsupported_transaction",
    ]);
    const same = both(ok).map((a) => ({ ...a, label: "operator-a" }));
    expect(run(base(same, { transaction: "nope" }))).toEqual(["unknown", "source_unusable"]);
    // a malformed id wins over the sources' state: it is refused without a read
    expect(
      run(
        base(
          [
            { label: "operator-a", kind: "unreachable" },
            { label: "operator-b", kind: "unreachable" },
          ],
          { transaction: "nope" },
        ),
      ),
    ).toEqual(["unknown", "not_found"]);
  });

  it("takes a block time only in whole seconds of a sane size (S2)", () => {
    const time = (t: number) => ({ ...ok, block: { ...ok.block, time: t } });
    for (const t of [NONCE_AT, NaN, 0, -5, 1.5, Infinity])
      expect(run(base(both(time(t))))).toEqual(["unknown", "source_unusable"]);
  });

  it("never throws, whatever a source sends (S3)", () => {
    const bad = [
      { ...ok, payer_account: "\ud800" },
      { ...ok, transfers: [evm({ position: { family: "evm", log_index: -1 } })] },
      { ...ok, transfers: [evm({ position: sat(1) })] },
      { ...ok, facts: ["unsupported_signer", "unsupported_transaction"] },
      { ...ok, facts: ["unsupported_signer", "unsupported_signer"] },
      { ...ok, facts: ["made_up"] },
      { ...ok, block: undefined },
      { ...ok, transfers: [{ ...evm(), amount: 1000000 }] },
    ] as unknown as ChainReading[];
    for (const r of bad) {
      const input = base(both(r));
      expect(run(input)).toEqual(["unknown", "source_unusable"]);
    }
  });

  it("shows no block, finality or match when the sources disagree (S4)", () => {
    const [a] = both(ok);
    if (a === undefined) throw new Error("fixture");
    const other = { ...ok, block: { ...ok.block, hash: `0x${"ee".repeat(32)}` } };
    for (const second of [
      { label: "operator-b", kind: "not_found" as const },
      { label: "operator-b", kind: "reading" as const, reading: other },
    ]) {
      const input = base([a, second]);
      const e = ev(input);
      expect([e.block, e.final, e.nonce_matched]).toEqual([null, null, null]);
    }
  });

  it("never shows a pass with a payer or payee out of its form (S5)", () => {
    const upper = `0x${"A".repeat(40)}`;
    const r = { ...ok, transfers: [evm({ to_owner: upper })] };
    expect(run(base(both(r)))).toEqual(["unknown", "source_unusable"]);
  });

  it("refuses a long id before any arithmetic, and counts 63 and 65 bytes out (S6)", () => {
    const started = Date.now();
    expect(transactionIdOf("solana:x", "2".repeat(200_000))).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
    expect(transactionIdOf("solana:x", "1".repeat(64))).toBe("1".repeat(64));
    expect(transactionIdOf("solana:x", "1".repeat(63))).toBeNull();
    expect(transactionIdOf("solana:x", "1".repeat(65))).toBeNull();
    // 63 bytes: a 1 then 62 zero bytes; 65 bytes: z repeated to overflow 64
    expect(transactionIdOf("solana:x", `2${"1".repeat(63)}`)).toBeNull();
    expect(transactionIdOf("solana:x", "z".repeat(88))).toBeNull();
  });

  it("covers the remaining orders and the fallback's scope (S7)", () => {
    // two bound transfers, none to the payee: fail payee on the first
    const two = [
      evm({ to: OTHER, to_owner: OTHER }),
      evm({ to: OTHER, to_owner: OTHER, position: at(8) }),
    ];
    const input = base(both({ ...ok, transfers: two }));
    expect(run(input)).toEqual(["fail", "payee"]);
    const e = ev(input);
    expect([e.payer, e.payee, e.amount, e.nonce_matched]).toEqual([WALLET, OTHER, "1000000", true]);
    // the fallback holds a split, two matches and a fail on the payee
    const held = (r: ChainReading) => run(solana(both(r), { solana_fallback: true }));
    const split = [sol(), sol({ to: ATA_X, to_owner: SOL_X, position: sat(3) })];
    const pair = [sol(), sol({ position: sat(3, 0) })];
    const away = [sol({ to: ATA_X, to_owner: SOL_X })];
    for (const transfers of [split, pair, away])
      expect(held(reading("solana", { transfers }))).toEqual(["unknown", "binding_unconfirmed"]);
    // and does not hold what is a fact of the transaction
    const via = sol({ from: ATA_X, from_owner: SOL_X, bound: false, position: sat(4) });
    expect(held(reading("solana", { transfers: [...away, via] }))).toEqual([
      "unknown",
      "unsupported_transaction",
    ]);
    expect(held(reading("solana", { facts: ["unsupported_signer"] }))).toEqual([
      "unknown",
      "unsupported_signer",
    ]);
    expect(held(reading("solana", { facts: ["unsupported_destination"] }))).toEqual([
      "unknown",
      "unsupported_destination",
    ]);
    // clock before unbound; refund before split; split before multiple
    const early = { ...ok.block, time: NONCE_AT / 1000 - 61 };
    expect(run(base(both({ ...ok, block: early, transfers: [evm({ bound: false })] })))).toEqual([
      "unknown",
      "clock_anomaly",
    ]);
    const refund = evm({
      from: PAY_TO,
      to: WALLET,
      from_owner: PAY_TO,
      to_owner: WALLET,
      bound: false,
      position: at(11),
    });
    const leg = evm({ to: OTHER, to_owner: OTHER, bound: false, position: at(9) });
    expect(run(base(both({ ...ok, transfers: [evm(), leg, refund] })))).toEqual([
      "unknown",
      "refund_in_transaction",
    ]);
    expect(run(base(both({ ...ok, transfers: [evm(), evm({ position: at(8) }), leg] })))).toEqual([
      "unknown",
      "split_payment",
    ]);
    // a refund with nothing bound to the payee
    expect(
      run(base(both({ ...ok, transfers: [evm({ to: OTHER, to_owner: OTHER }), refund] }))),
    ).toEqual(["unknown", "refund_in_transaction"]);
    // more than two answers: not the two configured sources
    const [a, b] = both(ok);
    if (a === undefined || b === undefined) throw new Error("fixture");
    expect(run(base([a, b, { label: "operator-c", kind: "unreachable" }]))).toEqual([
      "unknown",
      "no_sources",
    ]);
    // an unknown's evidence names no transfer
    const u = base(both({ ...ok, final: false }));
    const ue = ev(u);
    expect([ue.payer, ue.payee, ue.amount, ue.nonce_matched, ue.final]).toEqual([
      null,
      null,
      null,
      null,
      false,
    ]);
    // a base58 block hash and an inner index reach the evidence
    const inner = solana(both(reading("solana", { transfers: [sol({ position: sat(2, 1) })] })));
    const ie = ev(inner);
    expect(ie.chain_specific).toEqual({
      family: "solana",
      outer: 2,
      inner: 1,
      recent_blockhash: "H".repeat(44),
    });
    expect(ie.block).toEqual({ number: "24000000", hash: null });
  });
});

describe("the delta review of the judge (red before, green after)", () => {
  const ok = reading("evm");
  const unusable = ["unknown", "source_unusable"];

  it("never gives a verdict whose evidence the contract rejects (N1)", () => {
    const upper = `0x${"A".repeat(40)}`;
    expect(run(base(both({ ...ok, transfers: [evm({ to: upper, to_owner: upper })] })))).toEqual(
      unusable,
    );
    const empty = reading("solana", { transfers: [sol({ to: ATA_X, to_owner: "" })] });
    expect(run(solana(both(empty)))).toEqual(unusable);
    for (const block of [
      { ...ok.block, number: "0x16e3600" },
      { ...ok.block, hash: "" },
    ])
      expect(run(base(both({ ...ok, block })))).toEqual(unusable);
    const far = evm({ position: { family: "evm", log_index: 2 ** 40 } });
    expect(run(base(both({ ...ok, transfers: [far] })))).toEqual(unusable);
    const outer = sol({ position: { family: "solana", outer: 70_000, inner: null } });
    expect(run(solana(both(reading("solana", { transfers: [outer] }))))).toEqual(unusable);
  });

  it("never throws on a reading that is not plain JSON of the promised keys (N2)", () => {
    const bad = [
      null,
      { ...ok, extra: undefined },
      { ...ok, extra: 1n },
      { ...ok, extra: NaN },
      { ...ok, extra: new Date(0) },
      { ...ok, transfers: [{ ...evm(), f: () => 1 }] },
      Object.assign(Object.create({ inherited: 1 }) as object, ok),
      { ...ok, version: "1" },
    ] as unknown as ChainReading[];
    for (const r of bad) {
      const input = base(both(r));
      expect(run(input)).toEqual(["unknown", "source_unusable"]);
    }
    // a malformed reading beside `not_found` is unusable, and its evidence still parses
    const odd = { ...ok, version: "1" } as unknown as ChainReading;
    expect(
      run(base([{ label: "operator-a", kind: "reading", reading: odd }, notFound("operator-b")])),
    ).toEqual(unusable);
  });

  it("judges a failed transaction on its binding only (N3)", () => {
    const failed = (t: ChainTransfer) =>
      reading("solana", { succeeded: false, failed_binds: true, transfers: [t] });
    expect(run(solana(both(failed(sol({ amount: "abc" })))))).toEqual([
      "fail",
      "failed_transaction",
    ]);
    expect(run(solana(both(failed(sol({ from_owner: SOL_X })))))).toEqual([
      "fail",
      "failed_transaction",
    ]);
  });

  it("finds an unusable source before comparing the two (N4)", () => {
    const [, b] = both(ok);
    if (b === undefined) throw new Error("fixture");
    const wrongChain = { ...ok, network: "eip155:1" };
    expect(run(base([{ label: "operator-a", kind: "reading", reading: wrongChain }, b]))).toEqual(
      unusable,
    );
    const broken = { ...ok, block: undefined } as unknown as ChainReading;
    expect(
      run(
        base([{ label: "operator-a", kind: "reading", reading: broken }, notFound("operator-b")]),
      ),
    ).toEqual(unusable);
  });

  it("ties Solana's accounts to the ones derived from the approval (N5)", () => {
    const payee = reading("solana", { payee_account: ATA_X, transfers: [sol({ to: ATA_X })] });
    expect(run(solana(both(payee)))).toEqual(unusable);
    const payer = reading("solana", { payer_account: ATA_X, transfers: [sol({ from: ATA_X })] });
    expect(run(solana(both(payer)))).toEqual(unusable);
    // on Base the derived accounts are the wallet and pay_to themselves
    expect(run(base(both(ok), { accounts: { payer: OTHER, payee: PAY_TO } }))).toEqual(unusable);
  });

  it("shows no block or match from a reading both agree on but that is unusable (N6)", () => {
    for (const r of [
      { ...ok, network: "eip155:1", succeeded: false, failed_binds: true },
      { ...ok, version: 2 },
    ]) {
      const input = base(both(r));
      const e = ev(input);
      expect([e.block, e.final, e.nonce_matched]).toEqual([null, null, null]);
    }
    // failed_binds of a succeeded transaction is not a match
    const input = base(both({ ...ok, final: false, failed_binds: true }));
    expect(ev(input).nonce_matched).toBeNull();
  });

  it("never judges against a malformed approval or source label (N7)", () => {
    const early = both({ ...ok, block: { ...ok.block, time: 1000 } });
    const a = base(early).approved;
    for (const approved of [
      { ...a, nonce_at_ms: NaN },
      { ...a, nonce_at_ms: undefined as unknown as number },
      { ...a, wallet: WALLET.toUpperCase() },
    ])
      expect(run(base(early, { approved }))).toEqual(["unknown", "unsupported_transaction"]);
    // a nonce out of its form cannot be shown: no evidence, the caller holds the check
    const zz = base(early, { approved: { ...a, nonce: "zz" } });
    expect(judge(zz)).toMatchObject({ result: "unknown", terminal: true });
    expect(evidenceOf(zz, judge(zz), T)).toBeNull();
    const labels = both(ok).map((s, i) => ({ ...s, label: `rpc.example.com${String(i)}` }));
    expect(run(base(labels))).toEqual(["unknown", "no_sources"]);
  });

  it("names the amount of the transfer it shows, as the contract asks (N8, kept)", () => {
    // two bound transfers elsewhere of half each: the evidence shows the first, whose amount
    // differs from the approval, and the receipt contract names a differing amount
    const half = [
      evm({ to: OTHER, to_owner: OTHER, amount: "500000" }),
      evm({
        to: OTHER,
        to_owner: OTHER,
        amount: "500000",
        position: { family: "evm", log_index: 8 },
      }),
    ];
    expect(run(base(both({ ...ok, transfers: half })))).toEqual(["fail", "payee+amount"]);
  });
});

describe("transfers in the chain's order (C4's S3 on the spec: the first by position)", () => {
  const ok = reading("evm");
  it("refuses a reading whose transfers are out of order or share a place", () => {
    const at = (i: number) => ({ family: "evm" as const, log_index: i });
    const away = (i: number) => evm({ to: OTHER, to_owner: OTHER, position: at(i) });
    expect(run(base(both({ ...ok, transfers: [away(3), away(8)] })))).toEqual(["fail", "payee"]);
    for (const transfers of [
      [away(8), away(3)],
      [away(3), away(3)],
    ])
      expect(run(base(both({ ...ok, transfers })))).toEqual(["unknown", "source_unusable"]);
    const sat = (outer: number, inner: number | null) => ({
      family: "solana" as const,
      outer,
      inner,
    });
    const s = (outer: number, inner: number | null) =>
      sol({ to: ATA_X, to_owner: SOL_X, position: sat(outer, inner) });
    const fine = [s(2, null), s(2, 0), s(2, 1), s(3, null)];
    expect(run(solana(both(reading("solana", { transfers: fine }))))).toEqual(["fail", "payee"]);
    for (const transfers of [
      [s(2, 0), s(2, null)],
      [s(2, 1), s(2, 0)],
      [s(3, null), s(2, 0)],
      [s(2, 0), s(2, 0)],
    ])
      expect(run(solana(both(reading("solana", { transfers }))))).toEqual([
        "unknown",
        "source_unusable",
      ]);
  });
});

describe("the gate review of the judge (red before, green after)", () => {
  const ok = reading("evm");
  const at = (i: number) => ({ family: "evm" as const, log_index: i });

  it("ends an owner mismatch at once, and keeps Base owners equal to the addresses (S1)", () => {
    const j = judge(solana(both(reading("solana", { transfers: [sol({ to_owner: SOL_X })] }))));
    expect([j.reason, j.terminal]).toEqual(["unsupported_transaction", true]);
    // a failed transaction skips the owner cross-check (§3a.3)
    const failed = reading("solana", {
      succeeded: false,
      failed_binds: true,
      transfers: [sol({ to_owner: SOL_X })],
    });
    expect(run(solana(both(failed)))).toEqual(["fail", "failed_transaction"]);
    // on Base an address is its own owner: anything else is the source's error
    const odd = { ...ok, transfers: [evm({ to: OTHER, to_owner: PAY_TO })] };
    expect(run(base(both(odd)))).toEqual(["unknown", "source_unusable"]);
  });

  it("says whether the check ends, and not_found only ends without a read (S2)", () => {
    expect(judge(base(both(ok), { transaction: "nope" }))).toMatchObject({
      reason: "not_found",
      terminal: true,
    });
    const nothing = base([notFound("operator-a"), notFound("operator-b")]);
    expect(judge(nothing)).toMatchObject({ reason: "not_found", terminal: false });
    const [a] = both(ok);
    if (a === undefined) throw new Error("fixture");
    const rechecked: [JudgeInput, string][] = [
      [base([a, { label: "operator-b", kind: "unreachable" }]), "source_unreachable"],
      [base([a, { label: "operator-b", kind: "unusable" }]), "source_unusable"],
      [base([a, notFound("operator-b")]), "sources_disagree"],
      [base(both({ ...ok, final: false })), "pending_finality"],
    ];
    for (const [input, reason] of rechecked)
      expect(judge(input)).toMatchObject({ reason, terminal: false });
    for (const input of [
      base(both(ok), { network_enabled: false }),
      base(both({ ...ok, transfers: [evm({ bound: false })] })),
      base(both({ ...ok, block: { ...ok.block, time: 1000 } })),
    ])
      expect(judge(input).terminal).toBe(true);
    // a report with no transaction (§3a.9): not_found at once, and evidence of nothing read
    const none = base(both(ok), { transaction: null });
    expect(judge(none)).toMatchObject({ reason: "not_found", terminal: true });
    const e = ev(none);
    expect([e.transaction, e.block, e.final, e.sources]).toEqual([null, null, null, []]);
  });

  it("gives no evidence for an approval it cannot show, and parses every other (S3)", () => {
    const cosmos = base(both(ok), {
      approved: { ...base(both(ok)).approved, network: "cosmos:hub" },
    });
    expect(judge(cosmos)).toMatchObject({ reason: "no_sources" });
    expect(evidenceOf(cosmos, judge(cosmos), T)).toBeNull();
    const bad = base(both(ok), { transaction: "x".repeat(300) });
    expect(evidenceOf(bad, judge(bad), T)).toBeNull();
  });

  it("keeps each neighbouring pair of §3a.5 in order when both hold (S4)", () => {
    const [a] = both(ok);
    if (a === undefined) throw new Error("fixture");
    // 1/2, 2/3
    expect(run(base([a], { network_enabled: false }))).toEqual(["unknown", "network_disabled"]);
    expect(
      run(
        base([
          { label: "operator-a", kind: "unreachable" },
          { label: "operator-a", kind: "unreachable" },
        ]),
      ),
    ).toEqual(["unknown", "source_unusable"]);
    // 7/8
    expect(
      run(
        base(
          both({ ...ok, facts: ["unsupported_transaction_version", "unsupported_transaction"] }),
        ),
      ),
    ).toEqual(["unknown", "unsupported_transaction_version"]);
    // 9/10
    const early = { ...ok.block, time: NONCE_AT / 1000 - 61 };
    expect(run(base(both({ ...ok, final: false, block: early })))).toEqual([
      "unknown",
      "pending_finality",
    ]);
    // 11/12, 12/13, 13/15
    expect(
      run(base(both({ ...ok, facts: ["unsupported_signer"], transfers: [evm({ bound: false })] }))),
    ).toEqual(["unknown", "unbound_transfer"]);
    expect(
      run(base(both({ ...ok, facts: ["unsupported_signer", "unsupported_destination"] }))),
    ).toEqual(["unknown", "unsupported_signer"]);
    const refund = evm({
      from: PAY_TO,
      to: WALLET,
      from_owner: PAY_TO,
      to_owner: WALLET,
      bound: false,
      position: at(11),
    });
    expect(
      run(base(both({ ...ok, facts: ["unsupported_destination"], transfers: [evm(), refund] }))),
    ).toEqual(["unknown", "unsupported_destination"]);
    // 17/18: two bound to the payee, each of the wrong amount
    const two = [evm({ amount: "5" }), evm({ amount: "5", position: at(8) })];
    expect(run(base(both({ ...ok, transfers: two })))).toEqual(["unknown", "multiple_matches"]);
    // a failed Solana transaction: finality and the clock come first
    const failed = reading("solana", { succeeded: false, failed_binds: true, transfers: [] });
    expect(run(solana(both({ ...failed, final: false })))).toEqual(["unknown", "pending_finality"]);
    expect(run(solana(both({ ...failed, block: { ...failed.block, time: 1000 } })))).toEqual([
      "unknown",
      "clock_anomaly",
    ]);
  });

  it("takes a source label only as a string of its form (nit)", () => {
    const answers = both(ok).map((s, i) => ({ ...s, label: i === 0 ? ["operator-a"] : "b" }));
    expect(run(base(answers as unknown as SourceAnswer[]))).toEqual(["unknown", "no_sources"]);
  });
});

describe("exactly two answers (C4 OK 7749023420, item 1)", () => {
  it("ends no_sources, terminal, on a third answer, even one that agrees", () => {
    const ok = reading("evm");
    const three: SourceAnswer[] = [
      ...both(ok),
      { label: "operator-c", kind: "reading", reading: ok },
    ];
    expect(run(base(three))).toEqual(["unknown", "no_sources"]);
    expect(judge(base(three)).terminal).toBe(true);
  });
});

describe("two sources with one label (C4 OK 7749023420, item 2)", () => {
  const ok = reading("evm");
  it("makes the second unusable, re-checked, and never passes", () => {
    const same = both(ok).map((a) => ({ ...a, label: "operator-a" }));
    const j = judge(base(same));
    expect([j.result, j.reason, j.terminal]).toEqual(["unknown", "source_unusable", false]);
    for (const r of [ok, reading("solana")])
      expect(judge(base(both(r).map((a) => ({ ...a, label: "operator-b" })))).result).not.toBe(
        "pass",
      );
  });
  it("keeps 2/3 in order with one source and one unreachable", () => {
    expect(run(base([{ label: "operator-a", kind: "unreachable" }]))).toEqual([
      "unknown",
      "no_sources",
    ]);
  });
});

describe("the transaction in the reading (C4 OK 7749023420, item 3)", () => {
  const ok = reading("evm");
  it("must be the reported transaction, and is in the digest", () => {
    const other = { ...ok, transaction: `0x${"cd".repeat(32)}` };
    expect(run(base(both(other)))).toEqual(["unknown", "source_unusable"]);
    expect(run(base(both({ ...ok, transaction: TX.toUpperCase() })))).toEqual([
      "unknown",
      "source_unusable",
    ]);
    // a reported id in upper case is normalised before the comparison
    expect(run(base(both(ok), { transaction: `0x${"AB".repeat(32)}` }))).toEqual(["pass", ""]);
    expect(readingDigest(ok)).not.toBe(readingDigest(other));
  });
});

describe("the Solana block in the evidence (ADR-019a §3a.6, C4 7753774526)", () => {
  it("shows the slot with no hash, and the recent blockhash beside the transfer", () => {
    const sat = (outer: number, inner: number) => ({ family: "solana" as const, outer, inner });
    const e = ev(solana(both(reading("solana", { transfers: [sol({ position: sat(2, 1) })] }))));
    expect(e.block).toEqual({ number: "24000000", hash: null });
    expect(e.chain_specific).toEqual({
      family: "solana",
      outer: 2,
      inner: 1,
      recent_blockhash: "H".repeat(44),
    });
    // Base keeps its block hash
    expect(ev(base(both(reading("evm")))).block?.hash).not.toBeNull();
  });

  it("reads a Solana block hash out of base58 form as unusable, never a verdict", () => {
    const at = (hash: string) =>
      run(solana(both(reading("solana", { block: { ...reading("solana").block, hash } }))));
    expect(at("H".repeat(44))).toEqual(["pass", ""]);
    for (const hash of ["abc", "H".repeat(45), `0x${"cd".repeat(32)}`, "0".repeat(44)])
      expect(at(hash), hash).toEqual(["unknown", "source_unusable"]);
    // a failed transaction keeps the slot only: its recent blockhash is in the reading's digest
    const failed = ev(solana(both(reading("solana", { succeeded: false, transfers: [] }))));
    expect([failed.block, failed.chain_specific]).toEqual([
      { number: "24000000", hash: null },
      null,
    ]);
  });
});

describe("Solana's -32015 answer and its listed asset (ADR-019a §3a.1, §3a.6)", () => {
  const newer = (label: string): SourceAnswer => ({ label, kind: "unsupported_version" });
  const one = (label: string, kind: "unreachable" | "unusable"): SourceAnswer => ({ label, kind });
  const read = (label: string): SourceAnswer => ({
    label,
    kind: "reading",
    reading: reading("solana"),
  });

  it("is unsupported_transaction_version, terminal, from both sources only", () => {
    const { j } = judged(solana([newer("operator-a"), newer("operator-b")]));
    expect([j.result, j.reason, j.terminal]).toEqual([
      "unknown",
      "unsupported_transaction_version",
      true,
    ]);
  });

  it("is a source out of form on Base, beside any answer", () => {
    const evmRead = (label: string): SourceAnswer => ({
      label,
      kind: "reading",
      reading: reading("evm"),
    });
    for (const other of [newer("operator-b"), evmRead("operator-b"), notFound("operator-b")]) {
      expect(run(base([newer("operator-a"), other]))).toEqual(["unknown", "source_unusable"]);
      const swapped = { ...other, label: "operator-a" } as SourceAnswer;
      expect(run(base([swapped, newer("operator-b")]))).toEqual(["unknown", "source_unusable"]);
    }
  });

  it("ends one -32015 by the other source's answer", () => {
    for (const [other, reason] of [
      [read("operator-b"), "sources_disagree"],
      [notFound("operator-b"), "sources_disagree"],
      [one("operator-b", "unreachable"), "source_unreachable"],
      [one("operator-b", "unusable"), "source_unusable"],
    ] as const) {
      expect(run(solana([newer("operator-a"), other]))).toEqual(["unknown", reason]);
      const swapped = { ...other, label: "operator-a" } as SourceAnswer;
      expect(run(solana([swapped, newer("operator-b")]))).toEqual(["unknown", reason]);
    }
  });

  it("ends a Solana approval of an asset the registry does not list as USDC", () => {
    const devnet = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
    const of = (network: string, asset: string) =>
      solana(both(reading("solana")), {
        approved: { ...solana([]).approved, network, asset },
      });
    // the mainnet mint on devnet, a listed asset that is not USDC (EURC), a mint the registry does
    // not hold, a network it does not hold, and devnet USDC, which the registry does not list yet
    for (const input of [
      of(devnet, SOL_USDC),
      of("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr"),
      of("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", SOL_X),
      of("solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z", SOL_USDC),
      of(devnet, "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"),
    ])
      expect(judge(input)).toMatchObject({ reason: "unsupported_transaction", terminal: true });
    // before the sources' state: an unreachable source does not change it
    const down = solana([newer("operator-a"), one("operator-b", "unreachable")], {
      approved: { ...solana([]).approved, asset: SOL_X },
    });
    expect(run(down)).toEqual(["unknown", "unsupported_transaction"]);
    // the listed USDC passes, with its decimals from the registry
    expect(run(solana(both(reading("solana"))))).toEqual(["pass", ""]);
    expect(solanaListedDecimals("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", SOL_USDC)).toBe(6);
    expect(solanaListedDecimals("eip155:8453", USDC)).toBeNull();
  });
});

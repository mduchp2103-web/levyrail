// Base's reader of `chain_payment` (ADR-019 §2.3, §2.4, §2.7, §5 item 1; ADR-019a §3a, §5),
// end to end through `judge`: in-memory fakes of the `chain_read` port answer with JSON-RPC results
// in the shape a Base node returns them (derived vectors, ADR-019a §5: no network), and every
// judgement's evidence is checked against the contract's `ChainPaymentResult`.
import { ChainPaymentResult } from "@levyrail/contracts/api";
import { isDeepStrictEqual } from "node:util";

import { describe, expect, it } from "vitest";
import {
  AUTHORIZATION_USED_TOPIC,
  TRANSFER_TOPIC,
  readBase,
  readBuilderCodes,
  withBuilderCodes,
} from "../src/chain/evm-base.js";
import {
  type ChainCall,
  type ChainReadAnswer,
  type ChainReadPort,
  type ChainSource,
  checkedCall,
  loadChainSources,
} from "../src/chain/port.js";
import { type Approved, type JudgeInput, evidenceOf, judge } from "../src/chain/shared.js";

const NETWORK = "eip155:8453";
const CHAIN_ID = "0x2105";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const WALLET = "0x5e2f9c1a7b3d4e6f8091a2b3c4d5e6f708192a3b";
const PAY_TO = "0x9a8b7c6d5e4f30211203f4e5d6c7b8a99a8b7c6d";
const OTHER = "0x3333333333333333333333333333333333333333";
const FACILITATOR = "0x4444444444444444444444444444444444444444";
const FORGER = "0x6666666666666666666666666666666666666666";
const NONCE = `0x${"0f1e2d3c".repeat(8)}`;
const TX = `0x${"7a".repeat(31)}01`;
const BLOCK = 24_000_000n;
const BLOCK_HEX = `0x${BLOCK.toString(16)}`;
const BLOCK_HASH = `0x${"b1".repeat(32)}`;
const NONCE_AT = Date.parse("2026-12-18T10:00:00Z");
const T = "2026-12-18T10:05:00Z";
const LEVYRAIL_CODE = "levyrail";

const approved: Approved = {
  network: NETWORK,
  wallet: WALLET,
  pay_to: PAY_TO,
  asset: USDC,
  amount: "1000000",
  nonce: NONCE,
  nonce_at_ms: NONCE_AT,
};

const { sources: loaded } = loadChainSources({
  LEVYRAIL_CHAIN_RPC_BASE_1: "operator-a|https://rpc-a.example/k",
  LEVYRAIL_CHAIN_RPC_BASE_2: "operator-b|https://rpc-b.example/k",
});
const SOURCES = loaded[NETWORK] ?? [];
const [SOURCE_A] = SOURCES as [ChainSource, ChainSource];

// ---- JSON-RPC answers in a Base node's shape ----

const hex = (n: bigint | number): string => `0x${n.toString(16)}`;
const word = (n: bigint): string => `0x${n.toString(16).padStart(64, "0")}`;
const topicOf = (address: string): string => `0x${"0".repeat(24)}${address.slice(2)}`;

interface RawLog {
  address: string;
  topics: string[];
  data: string;
  logIndex: string;
  [k: string]: unknown;
}
const log = (index: number, address: string, topics: string[], data = "0x"): RawLog => ({
  address,
  topics,
  data,
  blockNumber: BLOCK_HEX,
  blockHash: BLOCK_HASH,
  transactionHash: TX,
  transactionIndex: "0x5",
  logIndex: hex(index),
  removed: false,
});
/** EIP-3009 `AuthorizationUsed(authorizer, nonce)`, both indexed, no data. */
const auth = (index: number, authorizer = WALLET, nonce = NONCE, address = USDC): RawLog =>
  log(index, address, [AUTHORIZATION_USED_TOPIC, topicOf(authorizer), nonce]);
const transfer = (
  index: number,
  from = WALLET,
  to = PAY_TO,
  value = 1_000_000n,
  address = USDC,
): RawLog => log(index, address, [TRANSFER_TOPIC, topicOf(from), topicOf(to)], word(value));
/** A bound payment: the authorization, then its transfer at the next log index. */
const pay = (index: number, to = PAY_TO, value = 1_000_000n): RawLog[] => [
  auth(index),
  transfer(index + 1, WALLET, to, value),
];

const receipt = (logs: RawLog[], over: Record<string, unknown> = {}) => ({
  blockHash: BLOCK_HASH,
  blockNumber: BLOCK_HEX,
  contractAddress: null,
  cumulativeGasUsed: "0x2dc6c0",
  effectiveGasPrice: "0x5f5e100",
  from: FACILITATOR,
  gasUsed: "0x186a0",
  logs,
  logsBloom: `0x${"0".repeat(512)}`,
  status: "0x1",
  to: USDC,
  transactionHash: TX,
  transactionIndex: "0x5",
  type: "0x2",
  ...over,
});
const block = (number: bigint, hash: string, time: number) => ({
  number: hex(number),
  hash,
  parentHash: `0x${"a0".repeat(32)}`,
  timestamp: hex(time),
  transactions: [`0x${"c3".repeat(32)}`],
});

/** What one source holds; each method's answer, or a port failure. */
interface World {
  chainId: unknown;
  receipt: unknown;
  finalized: unknown;
  block: unknown;
  tx?: unknown;
}
const SECONDS = NONCE_AT / 1000;
const world = (logs: RawLog[] = pay(41), over: Partial<World> = {}): World => ({
  chainId: CHAIN_ID,
  receipt: receipt(logs),
  finalized: block(BLOCK + 10n, `0x${"f1".repeat(32)}`, SECONDS + 30),
  block: block(BLOCK, BLOCK_HASH, SECONDS + 1),
  ...over,
});

const FAIL = Symbol("fail");
type Reply = unknown;
const answerOf = (r: Reply): ChainReadAnswer => {
  if (r !== null && typeof r === "object" && "result" in r && "code" in r)
    return r as ChainReadAnswer;
  return { result: "ok", value: r };
};
const unavailable = (code: "refused" | "unreachable" | "unusable"): ChainReadAnswer => ({
  result: "unavailable",
  code,
});

/**
 * A fake of the port over one world per source label. A call that is not exactly, and as frozen
 * as, what `checkedCall` returns is recorded in `violations` and refused; every test asserts the
 * list empty. Recording, not throwing: a throw inside the port could be caught by the reader.
 */
const fakePort = (worlds: Record<string, World>) => {
  const calls: { label: string; call: ChainCall }[] = [];
  const violations: unknown[] = [];
  const port: ChainReadPort = (source, call) => {
    calls.push({ label: source.label, call });
    const checked = checkedCall("evm", call);
    if (checked === null || !Object.isFrozen(call) || !isDeepStrictEqual(checked, call)) {
      violations.push(call);
      return Promise.resolve(unavailable("refused"));
    }
    const w = worlds[source.label];
    if (w === undefined) return Promise.resolve(unavailable("refused"));
    const [first] = call.params;
    const pick = (): Reply => {
      switch (call.method) {
        case "eth_chainId":
          return w.chainId;
        case "eth_getTransactionReceipt":
          return w.receipt;
        case "eth_getBlockByNumber":
          if (first === "finalized") return w.finalized;
          if (first === BLOCK_HEX) return w.block;
          return null;
        case "eth_getTransactionByHash":
          return w.tx === undefined ? unavailable("refused") : w.tx;
        default:
          return unavailable("refused");
      }
    };
    const r = pick();
    if (r === FAIL) return Promise.reject(new Error("transport"));
    return Promise.resolve(answerOf(r));
  };
  return { port, calls, violations };
};

const input = (answers: JudgeInput["answers"], over: Partial<JudgeInput> = {}): JudgeInput => ({
  approved,
  accounts: { payer: WALLET, payee: PAY_TO },
  transaction: TX,
  network_enabled: true,
  solana_fallback: true,
  answers,
  ...over,
});

/** Reads both sources, judges, and checks the evidence against the contract. */
const check = async (
  a: World,
  b: World = a,
  over: { transaction?: string; network_enabled?: boolean; approved?: Approved } = {},
) => {
  const { port, calls, violations } = fakePort({ "operator-a": a, "operator-b": b });
  const ap = over.approved ?? approved;
  const answers = await readBase(port, SOURCES, ap, over.transaction ?? TX);
  expect(violations).toEqual([]);
  const i = input(answers, {
    approved: ap,
    transaction: over.transaction ?? TX,
    network_enabled: over.network_enabled ?? true,
  });
  const j = judge(i);
  const evidence = evidenceOf(i, j, T);
  if (evidence === null) throw new Error("no evidence for a well-formed approval");
  const parsed = ChainPaymentResult.safeParse({
    result_id: "01900000-0000-7000-8000-0000000000b1",
    check: "chain_payment",
    result: j.result,
    checked_at: T,
    evidence,
  });
  expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
  return { j, evidence, answers, calls, outcome: [j.result, j.reason ?? j.failed.join("+")] };
};
const run = async (a: World, b: World = a, over = {}) => (await check(a, b, over)).outcome;

describe("Base: the cases of ADR-019 §5 item 1, through judge", () => {
  it("passes a final, bound payment of what was approved, on two agreeing sources", async () => {
    const { outcome, evidence, j, answers } = await check(world());
    expect(outcome).toEqual(["pass", ""]);
    expect(j.terminal).toBe(true);
    expect(answers.map((x) => x.kind)).toEqual(["reading", "reading"]);
    expect(evidence).toMatchObject({
      transaction: TX,
      block: { number: BLOCK.toString(), hash: BLOCK_HASH },
      chain_specific: { family: "evm", log_index: 42, builder_codes: null },
      payer: WALLET,
      payee: PAY_TO,
      asset: USDC,
      amount: "1000000",
      nonce_matched: true,
      final: true,
    });
    expect(JSON.stringify(evidence)).not.toMatch(/https?:|example/);
  });

  it("makes four calls of three listed methods, blocks with `false`, in order", async () => {
    const { calls } = await check(world());
    const a = calls.filter((c) => c.label === "operator-a").map((c) => c.call);
    expect(a).toEqual([
      { method: "eth_chainId", params: [] },
      { method: "eth_getTransactionReceipt", params: [TX] },
      { method: "eth_getBlockByNumber", params: ["finalized", false] },
      { method: "eth_getBlockByNumber", params: [BLOCK_HEX, false] },
    ]);
    expect(calls.filter((c) => c.label === "operator-b")).toHaveLength(4);
  });

  it("does not bind a reverted transaction (`status` 0): unbound_transfer (§3a.5)", async () => {
    const reverted = world([], { receipt: receipt([], { status: "0x0" }) });
    expect(await run(reverted)).toEqual(["unknown", "unbound_transfer"]);
  });

  it("fails a bound transfer to another payee, or of one unit more or less", async () => {
    expect(await run(world(pay(41, OTHER)))).toEqual(["fail", "payee"]);
    expect(await run(world(pay(41, PAY_TO, 1_000_001n)))).toEqual(["fail", "amount"]);
    expect(await run(world(pay(41, PAY_TO, 999_999n)))).toEqual(["fail", "amount"]);
    const { evidence } = await check(world(pay(41, OTHER, 5n)));
    expect(evidence).toMatchObject({ payee: OTHER, amount: "5", failed: ["payee", "amount"] });
  });

  it("keeps a 256-bit amount exact (rule 1)", async () => {
    const max = 2n ** 256n - 1n;
    const { outcome, evidence } = await check(world(pay(41, PAY_TO, max)));
    expect(outcome).toEqual(["fail", "amount"]);
    expect(evidence.amount).toBe(max.toString(10));
  });

  it("does not bind this nonce used by another authorizer (§3a.4: no payer fail)", async () => {
    const elsewhere = [auth(41, OTHER), transfer(42, OTHER, FORGER)];
    expect(await run(world(elsewhere))).toEqual(["unknown", "unbound_transfer"]);
    // to `pay_to`, the payee is paid from elsewhere with no bound transfer: §3a.2 makes it
    // `unsupported_transaction` (terminal) before `unbound_transfer` (precedence 8 before 11)
    const toPayee = [auth(41, OTHER), transfer(42, OTHER, PAY_TO)];
    const paid = await check(world(toPayee));
    expect(paid.outcome).toEqual(["unknown", "unsupported_transaction"]);
    expect(paid.j.terminal).toBe(true);
  });

  it("ignores logs of the right shape from another contract", async () => {
    const forged = [
      auth(41, WALLET, NONCE, FORGER),
      transfer(42, WALLET, PAY_TO, 1_000_000n, FORGER),
    ];
    expect(await run(world(forged))).toEqual(["unknown", "unbound_transfer"]);
    // a forged authorization next to a real, unbound transfer binds it no more
    const beside = [auth(41, WALLET, NONCE, FORGER), transfer(42)];
    expect(await run(world(beside))).toEqual(["unknown", "unbound_transfer"]);
  });

  it("does not bind a client's own nonce", async () => {
    const own = [auth(41, WALLET, `0x${"99".repeat(32)}`), transfer(42)];
    expect(await run(world(own))).toEqual(["unknown", "unbound_transfer"]);
    // a plain `transfer` (no authorization at all)
    expect(await run(world([transfer(42)]))).toEqual(["unknown", "unbound_transfer"]);
  });

  it("pairs a transfer only with the authorization at log index − 1", async () => {
    const gap = [auth(40), log(41, OTHER, [`0x${"12".repeat(32)}`]), transfer(42)];
    expect(await run(world(gap))).toEqual(["unknown", "unsupported_transaction"]);
  });

  it("finds two bound transfers: multiple_matches", async () => {
    expect(await run(world([...pay(41), ...pay(43)]))).toEqual(["unknown", "multiple_matches"]);
  });

  it("finds a second authorization of the wallet with another nonce: split_payment", async () => {
    // ADR-019 §5 item 1 "two authorizations": the other transfer leaves the payer unbound (§3a.2)
    const other = `0x${"9d".repeat(32)}`;
    const two = [...pay(41), auth(43, WALLET, other), transfer(44, WALLET, OTHER)];
    expect(await run(world(two))).toEqual(["unknown", "split_payment"]);
  });

  it("passes a deploy-plus-pay transaction (ERC-6492) with one bound transfer", async () => {
    const deploy = [
      log(38, WALLET, [`0x${"bc".repeat(32)}`, topicOf(OTHER)]),
      log(39, WALLET, [`0x${"c7".repeat(32)}`], word(1n)),
      log(40, OTHER, [`0x${"4f".repeat(32)}`, topicOf(WALLET)]),
    ];
    expect(await run(world([...deploy, ...pay(41)]))).toEqual(["pass", ""]);
  });

  it("finds a refund from payee to payer in the transaction", async () => {
    const refund = [...pay(41), transfer(43, PAY_TO, WALLET, 1_000_000n)];
    expect(await run(world(refund))).toEqual(["unknown", "refund_in_transaction"]);
  });

  it("finds a second leg from the payer: split_payment", async () => {
    const leg = [...pay(41), transfer(43, WALLET, OTHER, 10n)];
    expect(await run(world(leg))).toEqual(["unknown", "split_payment"]);
  });

  it("is pending until the receipt's block is at or below the finalized block", async () => {
    const pending = world(pay(41), { finalized: block(BLOCK - 1n, `0x${"f1".repeat(32)}`, 1) });
    expect(await run(pending)).toEqual(["unknown", "pending_finality"]);
    const at = world(pay(41), { finalized: block(BLOCK, BLOCK_HASH, SECONDS + 1) });
    expect(await run(at)).toEqual(["pass", ""]);
  });

  it("does not take a receipt whose block hash is not canonical: source_unusable", async () => {
    // ADR-019a §3a.10 (C4 7752421948): that source is unusable and re-checked, never a pass
    const orphaned = world(pay(41), { block: block(BLOCK, `0x${"0e".repeat(32)}`, SECONDS + 1) });
    const { outcome, j } = await check(world(), orphaned);
    expect(outcome).toEqual(["unknown", "source_unusable"]);
    expect(j.terminal).toBe(false);
    const both = await check(orphaned);
    expect(both.outcome).toEqual(["unknown", "source_unusable"]);
    expect(both.j.terminal).toBe(false);
  });

  it("is source_unusable when a source does not answer the finalized tag", async () => {
    expect(await run(world(), world(pay(41), { finalized: unavailable("unusable") }))).toEqual([
      "unknown",
      "source_unusable",
    ]);
    expect(await run(world(), world(pay(41), { finalized: null }))).toEqual([
      "unknown",
      "source_unusable",
    ]);
  });

  it("is source_unusable for another chain id, and reads nothing after it", async () => {
    const { outcome, calls } = await check(world(), world(pay(41), { chainId: "0x14a34" }));
    expect(outcome).toEqual(["unknown", "source_unusable"]);
    expect(calls.filter((c) => c.label === "operator-b").map((c) => c.call.method)).toEqual([
      "eth_chainId",
    ]);
  });

  it("is sources_disagree when the two sources differ", async () => {
    const hidden = world([...pay(41), transfer(43, PAY_TO, WALLET, 1n)]);
    expect(await run(world(), hidden)).toEqual(["unknown", "sources_disagree"]);
    const notYet = world(pay(41), { finalized: block(BLOCK - 1n, `0x${"f1".repeat(32)}`, 1) });
    expect(await run(world(), notYet)).toEqual(["unknown", "sources_disagree"]);
    const later = world(pay(41), { block: block(BLOCK, BLOCK_HASH, SECONDS + 2) });
    expect(await run(world(), later)).toEqual(["unknown", "sources_disagree"]);
    // each source self-consistent, on another block hash (ADR-019 §2.6: agree on the block hash)
    const h2 = `0x${"b2".repeat(32)}`;
    const logs2 = pay(41).map((l) => ({ ...l, blockHash: h2 }));
    const fork = world(logs2, {
      receipt: receipt(logs2, { blockHash: h2 }),
      block: block(BLOCK, h2, SECONDS + 1),
    });
    const { outcome, j } = await check(world(), fork);
    expect(outcome).toEqual(["unknown", "sources_disagree"]);
    expect(j.terminal).toBe(false);
  });

  it("is no_sources with one source only, and reads nothing", async () => {
    const { port, calls, violations } = fakePort({ "operator-a": world() });
    const answers = await readBase(port, [SOURCE_A], approved, TX);
    expect(calls).toEqual([]);
    expect(violations).toEqual([]);
    expect(judge(input(answers))).toMatchObject({
      result: "unknown",
      reason: "no_sources",
      terminal: true,
    });
  });

  it("passes a block 1 second after the draw, and not one 120 seconds before", async () => {
    expect(await run(world())).toEqual(["pass", ""]);
    const early = world(pay(41), { block: block(BLOCK, BLOCK_HASH, SECONDS - 120) });
    expect(await run(early)).toEqual(["unknown", "clock_anomaly"]);
  });
});

describe("Base: the cases of ADR-019a §5 and the sources' answers", () => {
  it("is not_found on both sources, and sources_disagree when only one finds it", async () => {
    const missing = world(pay(41), { receipt: null });
    const none = await check(missing);
    expect(none.outcome).toEqual(["unknown", "not_found"]);
    expect(none.j.terminal).toBe(false);
    expect(await run(world(), missing)).toEqual(["unknown", "sources_disagree"]);
  });

  it("ends a malformed id as not_found at once, with nothing read", async () => {
    const { outcome, calls, j } = await check(world(), world(), { transaction: "0x1234" });
    expect(outcome).toEqual(["unknown", "not_found"]);
    expect(j.terminal).toBe(true);
    expect(calls).toEqual([]);
  });

  it("reads an upper-case reported hash as the lower-case one", async () => {
    const { outcome, evidence } = await check(world(), world(), {
      transaction: `0x${TX.slice(2).toUpperCase()}`,
    });
    expect(outcome).toEqual(["pass", ""]);
    expect(evidence.transaction).toBe(TX);
  });

  it("is network_disabled while the switch is off, whatever the chain shows", async () => {
    expect(await run(world(), world(), { network_enabled: false })).toEqual([
      "unknown",
      "network_disabled",
    ]);
  });

  it("ends each malformed port answer as unusable, a synchronous throw as unreachable", async () => {
    // C4 on #1445, S1: the port promises a `ChainReadAnswer`; anything else is the source's fault
    const via = async (port: ChainReadPort) =>
      (await readBase(port, SOURCES, approved, TX)).map((x) => x.kind);
    const bad: unknown[] = [
      undefined,
      null,
      "ok",
      42,
      { result: "maybe" },
      { result: "unavailable", code: "later" },
      { result: "unavailable" },
      { result: "ok" },
    ];
    for (const b of bad)
      expect(
        await via(() => Promise.resolve(b as ChainReadAnswer)),
        String(bad.indexOf(b)),
      ).toEqual(["unusable", "unusable"]);
    const throwing: ChainReadPort = () => {
      throw new Error("synchronous");
    };
    expect(await via(throwing)).toEqual(["unreachable", "unreachable"]);
  });

  it("never throws out of readBase: a non-string id or a source not configured", async () => {
    const { port, calls } = fakePort({ "operator-a": world(), "operator-b": world() });
    const both = ["unusable", "unusable"];
    const kinds = (xs: { kind: string }[]) => xs.map((x) => x.kind);
    const id = { toString: () => TX } as unknown as string;
    expect(kinds(await readBase(port, SOURCES, approved, id))).toEqual(both);
    const withNull = [SOURCE_A, null] as unknown as ChainSource[];
    expect(kinds(await readBase(port, withNull, approved, TX))).toEqual(both);
    const forged = [SOURCE_A, { ...SOURCE_A, label: "operator-b" }];
    expect(kinds(await readBase(port, forged, approved, TX))).toEqual(both);
    expect(calls).toEqual([]);
  });

  it("is source_unreachable when a source does not answer or the transport fails", async () => {
    expect(await run(world(), world(pay(41), { receipt: unavailable("unreachable") }))).toEqual([
      "unknown",
      "source_unreachable",
    ]);
    expect(await run(world(), world(pay(41), { block: FAIL }))).toEqual([
      "unknown",
      "source_unreachable",
    ]);
    expect(await run(world(), world(pay(41), { chainId: unavailable("refused") }))).toEqual([
      "unknown",
      "source_unusable",
    ]);
  });

  it("is source_unusable for a source of another network or family", async () => {
    const { sources } = loadChainSources({
      LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_1: "operator-a|https://rpc-a.example/k",
      LEVYRAIL_CHAIN_RPC_BASE_SEPOLIA_2: "operator-b|https://rpc-b.example/k",
    });
    const { port, calls, violations } = fakePort({ "operator-a": world(), "operator-b": world() });
    const answers = await readBase(port, sources["eip155:84532"] ?? [], approved, TX);
    expect(answers.map((a) => a.kind)).toEqual(["unusable", "unusable"]);
    expect(calls).toEqual([]);
    expect(violations).toEqual([]);
    // a Solana source given for Base is not read either
    const sol = loadChainSources({
      LEVYRAIL_CHAIN_RPC_SOLANA_1: "operator-a|https://rpc-a.example/k",
      LEVYRAIL_CHAIN_RPC_SOLANA_2: "operator-b|https://rpc-b.example/k",
    }).sources["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"];
    const other = fakePort({ "operator-a": world(), "operator-b": world() });
    const solAnswers = await readBase(other.port, sol ?? [], approved, TX);
    expect(solAnswers.map((a) => a.kind)).toEqual(["unusable", "unusable"]);
    expect(other.calls).toEqual([]);
  });

  it("finds an authorization that binds but that no transfer follows: unsupported", async () => {
    expect(await run(world([auth(41), log(42, USDC, [`0x${"8c".repeat(32)}`])]))).toEqual([
      "unknown",
      "unsupported_transaction",
    ]);
    expect(await run(world([...pay(41), auth(50)]))).toEqual([
      "unknown",
      "unsupported_transaction",
    ]);
  });

  it("lists a transfer into the payee from another account: paid from elsewhere", async () => {
    const via = [transfer(40, OTHER, PAY_TO), auth(41), transfer(42, WALLET, OTHER)];
    expect(await run(world(via))).toEqual(["unknown", "unsupported_transaction"]);
  });

  it("ignores the asset's other events and other transfers of no interest", async () => {
    const approval = log(39, USDC, [`0x${"8c".repeat(32)}`, topicOf(WALLET), topicOf(OTHER)]);
    const unrelated = transfer(40, OTHER, FORGER, 7n);
    expect(await run(world([approval, unrelated, ...pay(41)]))).toEqual(["pass", ""]);
  });

  it("takes logs in log-index order whatever order the source lists them in", async () => {
    expect(await run(world([...pay(41)].reverse()))).toEqual(["pass", ""]);
    // the highest log index the contract takes (2^31 − 1) is read
    expect(await run(world(pay(2 ** 31 - 2)))).toEqual(["pass", ""]);
  });

  it("takes upper-case hashes and checksummed addresses as their lower-case forms", async () => {
    const upper = (s: string) => `0x${s.slice(2).toUpperCase()}`;
    const logs = pay(41).map((l) => ({ ...l, address: upper(l.address) }));
    const shouting = world(logs, {
      receipt: receipt(logs, { blockHash: upper(BLOCK_HASH), transactionHash: upper(TX) }),
    });
    expect(await run(world(), shouting)).toEqual(["pass", ""]);
    // upper-case topics (the authorizer word, the nonce) and an upper-case canonical block hash
    const loud = pay(41).map((l) => ({ ...l, topics: l.topics.map(upper) }));
    const topics = world(loud, { block: block(BLOCK, upper(BLOCK_HASH), SECONDS + 1) });
    expect(await run(world(), topics)).toEqual(["pass", ""]);
  });

  it("never passes an approval whose addresses are not in their lower-case form", async () => {
    const mixed = { ...approved, wallet: `0x${WALLET.slice(2).toUpperCase()}` };
    const { j } = await check(world(), world(), { approved: mixed });
    expect(j.result).toBe("unknown");
    expect(j.terminal).toBe(true);
  });

  it("refuses each answer out of its form as source_unusable, never a verdict", async () => {
    const bad = (logs: RawLog[], over: Record<string, unknown> = {}) =>
      world(logs, { receipt: receipt(logs, over) });
    const cases: [string, World][] = [
      ["chain id with a leading zero", world(pay(41), { chainId: "0x02105" })],
      [
        "block number in upper case",
        bad(pay(41), { blockNumber: BLOCK_HEX.toUpperCase().replace("0X", "0x") }),
      ],
      ["chain id as a number", world(pay(41), { chainId: 8453 })],
      ["block number over 64 bits", bad(pay(41), { blockNumber: `0x1${"0".repeat(16)}` })],
      ["receipt of another transaction", bad(pay(41), { transactionHash: `0x${"7b".repeat(32)}` })],
      ["status that is not 0 or 1", bad(pay(41), { status: "0x2" })],
      ["status missing (a pre-Byzantium root)", bad(pay(41), { status: undefined })],
      ["reverted, yet with logs", bad(pay(41), { status: "0x0" })],
      ["logs not a list", bad(pay(41), { logs: {} })],
      ["receipt not an object", world(pay(41), { receipt: "0x1" })],
      ["two logs with one index", world([auth(41), transfer(41)])],
      ["a removed log", world([auth(41), { ...transfer(42), removed: true }])],
      [
        "a log of another block",
        world([auth(41), { ...transfer(42), blockHash: `0x${"0".repeat(64)}` }]),
      ],
      [
        "a transfer value of 31 bytes",
        world([auth(41), { ...transfer(42), data: `0x${"0".repeat(62)}` }]),
      ],
      [
        "a transfer with four topics",
        world([auth(41), { ...transfer(42), topics: [...transfer(42).topics, NONCE] }]),
      ],
      [
        "an address word with high bytes",
        world([
          auth(41),
          { ...transfer(42), topics: [TRANSFER_TOPIC, `0x${"1".repeat(64)}`, topicOf(PAY_TO)] },
        ]),
      ],
      ["an authorization with data", world([{ ...auth(41), data: word(1n) }, transfer(42)])],
      [
        "a log index with a leading zero",
        world([auth(41), { ...transfer(42), logIndex: "0x02a" }]),
      ],
      ["a log index past 2^31 − 1", world([auth(2 ** 31 - 1), transfer(2 ** 31)])],
      ["a log address that is not one", world([auth(41), { ...transfer(42), address: "0x1234" }])],
      [
        "block of another number",
        world(pay(41), { block: block(BLOCK + 1n, BLOCK_HASH, SECONDS) }),
      ],
      ["block missing at the receipt's number", world(pay(41), { block: null })],
      ["block time zero", world(pay(41), { block: block(BLOCK, BLOCK_HASH, 0) })],
      ["block time in milliseconds", world(pay(41), { block: block(BLOCK, BLOCK_HASH, NONCE_AT) })],
      ["finalized without a number", world(pay(41), { finalized: { hash: BLOCK_HASH } })],
      ["finalized without a hash", world(pay(41), { finalized: { number: hex(BLOCK + 10n) } })],
      [
        "a log of another transaction",
        world([auth(41), { ...transfer(42), transactionHash: `0x${"7c".repeat(32)}` }]),
      ],
      ["a log of another block number", world([auth(41), { ...transfer(42), blockNumber: "0x1" }])],
      [
        "a topic that is not hex",
        world([auth(41), { ...transfer(42), topics: [TRANSFER_TOPIC, "0xzz", topicOf(PAY_TO)] }]),
      ],
      ["transfer data that is not hex", world([auth(41), { ...transfer(42), data: "0xzz" }])],
      [
        "a log with five topics",
        world([auth(41), { ...transfer(42), topics: [...transfer(42).topics, NONCE, NONCE] }]),
      ],
    ];
    for (const [name, w] of cases)
      expect(await run(world(), w), name).toEqual(["unknown", "source_unusable"]);
  });

  it("reads a log that leaves out whose it is as out of form (C4 on #1445)", async () => {
    for (const k of ["transactionHash", "blockHash", "blockNumber", "removed"] as const) {
      const partial = Object.fromEntries(Object.entries(transfer(42)).filter(([n]) => n !== k));
      const w = world([auth(41), partial as unknown as RawLog]);
      expect(await run(world(), w), k).toEqual(["unknown", "source_unusable"]);
    }
  });

  it("orders the outcomes as §3a.5 when one reading meets two", async () => {
    const notFinal = { finalized: block(BLOCK - 1n, `0x${"f1".repeat(32)}`, 1) };
    // 9 pending_finality before 10 clock_anomaly
    const earlyPending = world(pay(41), {
      ...notFinal,
      block: block(BLOCK, BLOCK_HASH, SECONDS - 120),
    });
    expect(await run(earlyPending)).toEqual(["unknown", "pending_finality"]);
    // 10 clock_anomaly before 11 unbound_transfer
    const earlyUnbound = world([transfer(42)], { block: block(BLOCK, BLOCK_HASH, SECONDS - 120) });
    expect(await run(earlyUnbound)).toEqual(["unknown", "clock_anomaly"]);
    // 8 unsupported_transaction before 9 pending_finality
    expect(await run(world([...pay(41), auth(50)], notFinal))).toEqual([
      "unknown",
      "unsupported_transaction",
    ]);
    // 15 refund_in_transaction before 16 split_payment
    const both = [...pay(41), transfer(43, WALLET, OTHER, 1n), transfer(44, PAY_TO, WALLET, 1n)];
    expect(await run(world(both))).toEqual(["unknown", "refund_in_transaction"]);
    // 16 split_payment before 17 multiple_matches
    const split = [...pay(41), ...pay(43), transfer(45, WALLET, OTHER, 1n)];
    expect(await run(world(split))).toEqual(["unknown", "split_payment"]);
    // 17 multiple_matches before 18 fail
    expect(await run(world([...pay(41, PAY_TO, 5n), ...pay(43, PAY_TO, 5n)]))).toEqual([
      "unknown",
      "multiple_matches",
    ]);
  });
});

describe("Base Builder Codes (ADR-019a §4): information only", () => {
  // ERC-8021 Schema 2 suffixes, built with `ox`'s `Attribution.toDataSuffix` (ox 0.14.67)
  const WITH_LEVYRAIL =
    "a361616673656c6c6572617763636470617382686c6576797261696c656f74686572" +
    "00220280218021802180218021802180218021";
  const WITHOUT_S = "a261616673656c6c657261776363647000100280218021802180218021802180218021";
  const OTHER_S =
    "a361616673656c6c6572617381656f74686572616da266736f7572636566776562617070616e05" +
    "00270280218021802180218021802180218021";
  /** Schema 0 (`codes: ["baseapp", "levyrail"]`): not the schema the extension builds. */
  const SCHEMA_0 = "626173656170702c6c6576797261696c100080218021802180218021802180218021";
  const CALL = "e3ee160e" + "00".repeat(32 * 9);
  const tx = (input: string) => ({ hash: TX, from: FACILITATOR, to: USDC, input });
  const codes = async (t: unknown) => {
    const { port, calls } = fakePort({ "operator-a": world(pay(41), { tx: t }) });
    const read = await readBuilderCodes(port, SOURCE_A, TX, LEVYRAIL_CODE);
    expect(calls.map((c) => c.call)).toEqual([
      { method: "eth_getTransactionByHash", params: [TX] },
    ]);
    return read;
  };
  const ok = (present: boolean, levyrail: boolean) => ({
    source: "operator-a",
    read: "ok",
    present,
    levyrail_in_s: levyrail,
  });
  const unread = { source: "operator-a", read: "unavailable", present: null, levyrail_in_s: null };

  it("reads Levyrail's code among the service codes of a Schema 2 suffix", async () => {
    expect(await codes(tx(`0x${CALL}${WITH_LEVYRAIL}`))).toEqual(ok(true, true));
    expect(await codes(tx(`0x${CALL}${OTHER_S}`))).toEqual(ok(true, false));
    expect(await codes(tx(`0x${CALL}${WITHOUT_S}`))).toEqual(ok(true, false));
  });

  it("reads every CBOR item a Schema 2 map may hold, and refuses an unsound one", async () => {
    // `ox` with 25 service codes, registries and metadata of every simple type (ADR-019a §4)
    const RICH =
      "a461616673656c6c65726173981964737663306473766331647376633264737663336473766334647376633564" +
      "737663366473766337647376633864737663396573766331306573766331316573766331326573766331336573" +
      "766331346573766331356573766331366573766331376573766331386573766331396573766332306573766332" +
      "31657376633232657376633233686c6576797261696c6172a16161a26163663078323130356161782a30786438" +
      "6441364246323639363461463944376545643965303345353334313544333761413936303435616da7626f6bf5" +
      "626e6ff4636e696cf66166fa3fc00000636269671a000493e0636e6567266464656570a1646c69737482016178" +
      "010e02" +
      "8021".repeat(8);
    expect(await codes(tx(`0x${CALL}${RICH}`))).toEqual(ok(true, true));
    // by hand: a byte string and a tag in the metadata
    const BYTES_TAG = "a2617381686c6576797261696c616da261624201026174c105";
    expect(await codes(tx(`0x${BYTES_TAG}001902${"8021".repeat(8)}`))).toEqual(ok(true, true));
    const sized = (cbor: string) =>
      tx(`0x${cbor}${(cbor.length / 2).toString(16).padStart(4, "0")}02${"8021".repeat(8)}`);
    // an indefinite length, a key twice, a key that is not text, nesting past the bound
    for (const cbor of ["a161739fff", "a2617380617380", "a10180"])
      expect(await codes(sized(cbor)), cbor).toEqual(unread);
    expect(await codes(sized(`a1616d${"81".repeat(20)}00`))).toEqual(unread);
    expect(await codes(sized(`a1616d${"81".repeat(10)}00`))).toEqual(ok(true, false));
  });

  it("reads no suffix as not present, also when it is not at the end of the input", async () => {
    expect(await codes(tx(`0x${CALL}`))).toEqual(ok(false, false));
    expect(await codes(tx(`0x${WITH_LEVYRAIL}${CALL}`))).toEqual(ok(false, false));
  });

  it("records `unavailable` for a failure, a malformed suffix or another schema", async () => {
    expect(await codes(unavailable("unreachable"))).toEqual(unread);
    expect(await codes(unavailable("unusable"))).toEqual(unread);
    expect(await codes(FAIL)).toEqual(unread);
    expect(await codes(null)).toEqual(unread);
    expect(await codes({ ...tx(`0x${CALL}`), hash: `0x${"7b".repeat(32)}` })).toEqual(unread);
    expect(await codes(tx("0xabc"))).toEqual(unread);
    expect(await codes(tx(`0x${SCHEMA_0}`))).toEqual(unread);
    // Schema 1: a valid Schema 2 body with schema id 1 claims nothing (ADR-019a §4, C4 7752421948)
    expect(await codes(tx(`0x${WITHOUT_S.replace(/0280218021/, "0180218021")}`))).toEqual(unread);
    // a CBOR length that runs past the start of the input
    expect(await codes(tx(`0xa0ffff02${"8021".repeat(8)}`))).toEqual(unread);
    // a length that leaves bytes after the map, a text that is not UTF-8, `s` not a list
    expect(await codes(tx(`0xa000000202${"8021".repeat(8)}`))).toEqual(unread);
    expect(await codes(tx(`0xa1617362ffff000602${"8021".repeat(8)}`))).toEqual(unread);
    expect(await codes(tx(`0xa161736162000502${"8021".repeat(8)}`))).toEqual(unread);
  });

  it("reads only plain UTF-8 text as a code: no byte-order mark, no tag", async () => {
    const sized = (cbor: string) =>
      tx(`0x${cbor}${(cbor.length / 2).toString(16).padStart(4, "0")}02${"8021".repeat(8)}`);
    const LEV = "686c6576797261696c";
    // a byte-order mark before Levyrail's code, or before the key `s`, is another string
    expect(await codes(sized("a16173816befbbbf6c6576797261696c"))).toEqual(ok(true, false));
    expect(await codes(sized(`a164efbbbf7381${LEV}`))).toEqual(ok(true, false));
    // a tag is not text: around an `s` entry, a key or the top map
    for (const cbor of [`a1617381c1${LEV}`, `a1c1617381${LEV}`, `c1a1617381${LEV}`])
      expect(await codes(sized(cbor)), cbor).toEqual(unread);
    // `a` or `w` not text, an `s` entry not text
    for (const cbor of ["a1616101", "a1617701", "a161738101"])
      expect(await codes(sized(cbor)), cbor).toEqual(unread);
    // a length past 2^53 on a text, an array or a map; a truncated argument
    for (const cbor of [
      `a161737b${"ff".repeat(8)}`,
      `a161739b${"ff".repeat(8)}`,
      `bb${"ff".repeat(8)}`,
    ])
      expect(await codes(sized(cbor)), cbor).toEqual(unread);
    expect(await codes(tx(`0xa161739a0001000702${"8021".repeat(8)}`))).toEqual(unread);
  });

  it("makes no call and reads nothing for a wrong source, id or code", async () => {
    const t = tx(`0x${CALL}a161738160000502${"8021".repeat(8)}`);
    const read = async (source: unknown, id: unknown, code: unknown) => {
      const { port, calls, violations } = fakePort({ "operator-a": world(pay(41), { tx: t }) });
      const r = await readBuilderCodes(port, source as ChainSource, id as string, code as string);
      expect(violations).toEqual([]);
      return { r, calls: calls.length };
    };
    // the positive control: the same call answers with a code ""
    expect(await read(SOURCE_A, TX, "levyrail")).toEqual({ r: ok(true, false), calls: 1 });
    const sol = loadChainSources({
      LEVYRAIL_CHAIN_RPC_SOLANA_1: "operator-a|https://rpc-a.example/k",
      LEVYRAIL_CHAIN_RPC_SOLANA_2: "operator-b|https://rpc-b.example/k",
    }).sources["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"]?.[0];
    const none = { source: "", read: "unavailable", present: null, levyrail_in_s: null };
    for (const [name, source, id, code, want] of [
      ["an empty Levyrail code", SOURCE_A, TX, "", unread],
      ["a code that is not a string", SOURCE_A, TX, 7, unread],
      ["a Solana source", sol, TX, "levyrail", unread],
      ["an id that is not a hash", SOURCE_A, "0x12", "levyrail", unread],
      ["an id that is not a string", SOURCE_A, 12, "levyrail", unread],
      ["no source", null, TX, "levyrail", none],
      ["a source loadChainSources did not make", { ...SOURCE_A }, TX, "levyrail", none],
    ] as const)
      expect(await read(source, id, code), name).toEqual({ r: want, calls: 0 });
  });

  it("frames the suffix exactly: a bare marker, upper-case hex, non-minimal lengths", async () => {
    const MARKER = "8021".repeat(8);
    // a marker with no room for the length and schema id before it
    // and an empty payload (size 0): no map at all
    for (const input of [`0x${MARKER}`, `0x02${MARKER}`, `0x0002${MARKER}`, `0x000002${MARKER}`])
      expect(await codes(tx(input)), input).toEqual(unread);
    // hex is read case-blind: an upper-case input is the same bytes (a guard; the marker is digits)
    expect(await codes(tx(`0x${CALL}${WITH_LEVYRAIL}`.toUpperCase().replace("0X", "0x")))).toEqual(
      ok(true, true),
    );
    // a non-minimal length (`s` as 0x78 0x01) is accepted: lenient where it claims nothing
    const NON_MINIMAL = "a17801738178086c6576797261696c";
    const size = (NON_MINIMAL.length / 2).toString(16).padStart(4, "0");
    expect(await codes(tx(`0x${NON_MINIMAL}${size}02${MARKER}`))).toEqual(ok(true, true));
  });

  it("reads the codes with one call more on one source, held as the evidence's read", async () => {
    const w = world(pay(41), { tx: tx(`0x${CALL}${WITH_LEVYRAIL}`) });
    const { port, calls, violations } = fakePort({ "operator-a": w, "operator-b": w });
    const answers = await readBase(port, SOURCES, approved, TX);
    const read = await readBuilderCodes(port, SOURCE_A, TX, LEVYRAIL_CODE);
    expect(violations).toEqual([]);
    const i = input(answers);
    const j = judge(i);
    const evidence = evidenceOf(i, j, T);
    const plain = await check(world(pay(41), { tx: tx(`0x${CALL}`) }));
    expect(j).toEqual(plain.j);
    expect(evidence).toEqual(plain.evidence);
    if (evidence === null) throw new Error("a pass has evidence");
    // one call more than the check, on one source, and only that read differs in the evidence
    expect(calls.length).toBe(plain.calls.length + 1);
    expect(calls.at(-1)?.call.method).toBe("eth_getTransactionByHash");
    expect(calls.at(-1)?.label).toBe("operator-a");
    expect(withBuilderCodes(evidence, read)).toEqual({
      ...evidence,
      chain_specific: { family: "evm", log_index: 42, builder_codes: ok(true, true) },
    });
  });

  it("never changes the result: the same with and without a suffix", async () => {
    const plain = await check(world(pay(41), { tx: tx(`0x${CALL}`) }));
    const coded = await check(world(pay(41), { tx: tx(`0x${CALL}${WITH_LEVYRAIL}`) }));
    expect(plain.outcome).toEqual(["pass", ""]);
    expect(coded.outcome).toEqual(plain.outcome);
    expect(coded.evidence).toEqual(plain.evidence);
    // the payment check itself never asks for the transaction body
    expect(coded.calls.map((c) => c.call.method)).not.toContain("eth_getTransactionByHash");
  });

  it("goes into the evidence's Base part with its one source, valid for the contract", async () => {
    const { evidence, j } = await check(world());
    const read = await codes(tx(`0x${CALL}${WITH_LEVYRAIL}`));
    const withCodes = withBuilderCodes(evidence, read);
    expect(withCodes.chain_specific).toEqual({
      family: "evm",
      log_index: 42,
      builder_codes: ok(true, true),
    });
    for (const e of [withCodes, withBuilderCodes(evidence, unread as typeof read)]) {
      const parsed = ChainPaymentResult.safeParse({
        result_id: "01900000-0000-7000-8000-0000000000b2",
        check: "chain_payment",
        result: j.result,
        checked_at: T,
        evidence: e,
      });
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    }
    // evidence with no transfer has no Base part to hold it
    const none = (await check(world([transfer(42)]))).evidence;
    expect(withBuilderCodes(none, read)).toEqual(none);
  });

  it("holds a read only from one of the evidence's sources, else none", async () => {
    const { evidence, j } = await check(world());
    const read = await codes(tx(`0x${CALL}${WITH_LEVYRAIL}`));
    // a source with no label (one loadChainSources did not make) and a label not among the sources
    for (const label of ["", "operator-z"]) {
      const e = withBuilderCodes(evidence, { ...read, source: label });
      expect(e.chain_specific, label).toEqual({
        family: "evm",
        log_index: 42,
        builder_codes: null,
      });
      const parsed = ChainPaymentResult.safeParse({
        result_id: "01900000-0000-7000-8000-0000000000b3",
        check: "chain_payment",
        result: j.result,
        checked_at: T,
        evidence: e,
      });
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    }
  });
});

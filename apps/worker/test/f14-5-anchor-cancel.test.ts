// F14-5 (round 2, should-fix before mainnet): a person's cancel that is included uses the nonce,
// so the check records `nonce_consumed`, never leaves the address busy for good (ADR-023 §6.1).
// A cancel is a transaction of the anchor address to itself, value 0 and no data. Read as the
// cancel's own attempt, both sources agreeing that it is final makes it `nonce_used`; anything
// else with other data stays `sources_disagree`, for a person. Fake ports, no network.
import {
  type ChainCall,
  type ChainReadAnswer,
  type ChainSource,
  baseAnchorAddress,
  loadChainSources,
} from "@levyrail/connectors-verified/chain";
import type { AnchorOpenAttempt } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import {
  type BaseAnchorConfig,
  baseAnchorReader,
  baseRecordData,
  localBaseSigner,
} from "../src/anchor-base.js";
import type { ChainRpcPort } from "../src/chain-rpc.js";

const BASE = "eip155:8453";
const KEY = new Uint8Array(32).fill(5);
const ADDRESS = baseAnchorAddress(KEY);
const RECORD = { period: "2026-12-16", treeSize: 64, root: new Uint8Array(32).map((_, i) => i) };
const DATA = baseRecordData(RECORD);
const TX = `0x${"aa".repeat(32)}`;
const BLOCK_HASH = `0x${"bb".repeat(32)}`;
const hexq = (n: bigint) => `0x${n.toString(16)}`;

type Script = Record<string, (params: readonly unknown[]) => ChainReadAnswer>;
const ok = (value: unknown): ChainReadAnswer => ({ result: "ok", value });
const down: ChainReadAnswer = { result: "unavailable", code: "unreachable" };
const port =
  (scripts: Record<string, Script>): ChainRpcPort =>
  (source: ChainSource, call: ChainCall) => {
    const f = scripts[source.label]?.[call.method];
    return Promise.resolve(f === undefined ? down : f(call.params));
  };
const sources = (): readonly ChainSource[] =>
  loadChainSources({
    LEVYRAIL_CHAIN_RPC_BASE_1: "one|https://one.test/k",
    LEVYRAIL_CHAIN_RPC_BASE_2: "two|https://two.test/k",
  }).sources[BASE] ?? [];
const config = (p: ChainRpcPort): BaseAnchorConfig => ({
  chain: BASE,
  signer: localBaseSigner(KEY),
  minBalance: 10n ** 15n,
  maxFeePerGas: 1_000_000_000n,
  sources: sources(),
  send: p,
  read: p,
  now: () => new Date("2026-12-17T00:17:00.000Z"),
});
const attempt = (o: Partial<AnchorOpenAttempt> = {}): AnchorOpenAttempt => ({
  attemptId: "00000000-0000-4000-8000-000000000002",
  attempt: 2,
  fromAddress: ADDRESS,
  txId: TX,
  nonce: 4n,
  lastValidBlockHeight: null,
  recordedAt: new Date("2026-12-17T00:00:00Z"),
  sentAt: new Date("2026-12-17T00:00:01Z"),
  lastState: "replacement_sent",
  ...o,
});
/** A source that has the transaction in block 0x10, finalized at `final`. */
const has = (
  o: {
    input?: string;
    to?: string;
    from?: string;
    value?: string;
    final?: string;
    status?: string;
    gas?: bigint;
    nonce?: string;
  } = {},
): Script => ({
  eth_getTransactionReceipt: () =>
    ok({ transactionHash: TX, blockNumber: "0x10", blockHash: BLOCK_HASH, status: o.status ?? "0x1", gasUsed: hexq(o.gas ?? 21_000n), effectiveGasPrice: hexq(10n ** 9n), l1Fee: "0x1" }), // prettier-ignore
  eth_getTransactionByHash: () =>
    ok({ hash: TX, blockHash: BLOCK_HASH, from: o.from ?? ADDRESS, to: o.to ?? o.from ?? ADDRESS, value: o.value ?? "0x0", input: o.input ?? DATA, nonce: o.nonce ?? "0x4" }), // prettier-ignore
  eth_getBlockByNumber: (p) =>
    p[0] === "finalized" ? ok({ number: o.final ?? "0x20" }) : ok({ number: "0x10", hash: BLOCK_HASH, timestamp: "0x67609a04" }), // prettier-ignore
});
const read = (one: Script, two: Script, a = attempt()) =>
  baseAnchorReader(config(port({ one, two }))).read(a, RECORD);

describe("F14-5: a person's cancel on the anchor nonce", () => {
  it("final on both sources, to itself, value 0, no data: the nonce is used", async () => {
    const cancel = { input: "0x" };
    expect(await read(has(cancel), has(cancel))).toEqual({ outcome: "nonce_used" });
  });

  it("not final yet, or seen on one source only: not settled", async () => {
    expect(await read(has({ input: "0x", final: "0xf" }), has({ input: "0x" }))).toEqual({
      outcome: "not_found",
    });
    expect(await read(has({ input: "0x" }), has())).toEqual({ outcome: "sources_disagree" });
  });

  it("a cancel included but final on one source or on neither: not settled, the nonce is not read as used (rule 5)", async () => {
    // A cancel that is reorged out leaves the nonce to the original anchor, which can still land:
    // reading it as used before it is final would free a second send of the batch.
    const notFinal = { input: "0x", final: "0xf" };
    const finalOne = { input: "0x" };
    expect(await read(has(notFinal), has(notFinal))).toEqual({ outcome: "not_found" });
    expect(await read(has(finalOne), has(notFinal))).toEqual({ outcome: "not_found" });
    expect(await read(has(notFinal), has(finalOne))).toEqual({ outcome: "not_found" });
  });

  it("other data, another recipient, a value, or another address's attempt: for a person", async () => {
    const wrong = baseRecordData({ ...RECORD, treeSize: 128 });
    for (const o of [
      { input: wrong },
      { input: "0x", to: `0x${"ef".repeat(20)}` },
      { input: "0x", value: "0x1" },
    ])
      expect(await read(has(o), has(o))).toEqual({ outcome: "sources_disagree" });
    // another address's attempt, even when the chain shows that address's own cancel
    const elsewhere = `0x${"ef".repeat(20)}`;
    const theirs = { input: "0x", from: elsewhere };
    expect(await read(has(theirs), has(theirs), attempt({ fromAddress: elsewhere }))).toEqual({
      outcome: "sources_disagree",
    });
    // a cancel on another nonce than the attempt's
    expect(
      await read(has({ input: "0x", nonce: "0x5" }), has({ input: "0x", nonce: "0x5" })),
    ).toEqual({
      outcome: "sources_disagree",
    });
  });

  it("a reverted cancel used the nonce too; two sources that differ settle nothing", async () => {
    const reverted = { input: "0x", status: "0x0" };
    expect(await read(has(reverted), has(reverted))).toEqual({ outcome: "nonce_used" });
    expect(await read(has({ input: "0x", gas: 30_000n }), has({ input: "0x" }))).toEqual({
      outcome: "sources_disagree",
    });
    expect(await read(has({ input: "0x", status: "0x0" }), has({ input: "0x" }))).toEqual({
      outcome: "sources_disagree",
    });
  });
});

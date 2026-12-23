// The Base side of anchoring (ADR-023 §5.1–§5.3) against fake ports: each source answers per
// method from a script, and every call is kept. No network and no database.
import {
  type ChainCall,
  type ChainReadAnswer,
  type BaseAnchorFields,
  type ChainSource,
  MAX_ANCHOR_GAS,
  type SignedBaseAnchor,
  baseAnchorAddress,
  isBaseAnchorTransaction,
  loadChainSources,
} from "@levyrail/connectors-verified/chain";
import type { AnchorOpenAttempt } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import {
  AnchorRpcError,
  BASE_MIN_TIP,
  type BaseAnchorConfig,
  type BaseAnchorSigner,
  baseAnchorReader,
  baseAnchorSender,
  baseRecordData,
  localBaseSigner,
} from "../src/anchor-base.js";
import { AnchorSignerError } from "../src/anchor-send-job.js";
import type { ChainRpcPort } from "../src/chain-rpc.js";

const BASE = "eip155:8453";
const KEY = new Uint8Array(32).fill(5);
const ADDRESS = baseAnchorAddress(KEY);
const ROOT = new Uint8Array(32).map((_, i) => i);
const RECORD = { period: "2026-12-16", treeSize: 64, root: ROOT };
const DATA = baseRecordData(RECORD);
const TX = `0x${"aa".repeat(32)}`;
const BLOCK_HASH = `0x${"bb".repeat(32)}`;
const hexq = (n: bigint) => `0x${n.toString(16)}`;

type Script = Record<string, (params: readonly unknown[]) => ChainReadAnswer>;
const ok = (value: unknown): ChainReadAnswer => ({ result: "ok", value });
const down: ChainReadAnswer = { result: "unavailable", code: "unreachable" };

/** A port that answers per source label and method; it keeps each call as [label, method]. */
const fakePort = (scripts: Record<string, Script>) => {
  const calls: [string, string, readonly unknown[]][] = [];
  const port: ChainRpcPort = (source: ChainSource, call: ChainCall) => {
    calls.push([source.label, call.method, call.params]);
    const f = scripts[source.label]?.[call.method];
    return Promise.resolve(f === undefined ? down : f(call.params));
  };
  return { port, calls };
};

const twoSources = (): readonly ChainSource[] =>
  loadChainSources({
    LEVYRAIL_CHAIN_RPC_BASE_1: "one|https://one.test/k",
    LEVYRAIL_CHAIN_RPC_BASE_2: "two|https://two.test/k",
  }).sources[BASE] ?? [];

const config = (
  send: ChainRpcPort,
  read: ChainRpcPort,
  o: Partial<BaseAnchorConfig> = {},
): BaseAnchorConfig => ({
  // prettier-ignore
  chain: BASE,
  signer: localBaseSigner(KEY),
  minBalance: 10n ** 15n,
  maxFeePerGas: 1_000_000_000n,
  sources: twoSources(),
  send,
  read,
  now: () => new Date("2026-12-17T00:17:00.000Z"),
  ...o,
});

describe("baseRecordData", () => {
  it("is LRA1, the day, the tree size and the root, big-endian, 44 bytes", () => {
    const day = (20261216).toString(16).padStart(8, "0");
    expect(DATA).toBe(`0x4c524131${day}00000040${Buffer.from(ROOT).toString("hex")}`);
  });
  it("refuses a period, root or size out of form", () => {
    expect(() => baseRecordData({ ...RECORD, period: "20261216" })).toThrow(TypeError);
    expect(() => baseRecordData({ ...RECORD, root: new Uint8Array(31) })).toThrow(TypeError);
    expect(() => baseRecordData({ ...RECORD, treeSize: 2 ** 32 })).toThrow(TypeError);
  });
});

describe("baseAnchorSender", () => {
  const fees = (base: bigint, tip: bigint) => () =>
    ok({ baseFeePerGas: [hexq(base - 1n), hexq(base)], reward: [[hexq(tip)]] });

  it("needs the network's two sources and a fee cap of at least 1", () => {
    const { port } = fakePort({});
    expect(() => baseAnchorSender(config(port, port, { sources: twoSources().slice(0, 1) }))).toThrow(TypeError); // prettier-ignore
    expect(() => baseAnchorSender(config(port, port, { chain: "eip155:1" }))).toThrow(TypeError);
    expect(() => baseAnchorSender(config(port, port, { maxFeePerGas: 0n }))).toThrow(TypeError);
    expect(baseAnchorSender(config(port, port)).address).toBe(ADDRESS);
  });

  it("reads the balance from the first source, as a bigint", async () => {
    const { port, calls } = fakePort({ one: { eth_getBalance: () => ok("0x1bc16d674ec80000") } });
    expect(await baseAnchorSender(config(port, port)).balance()).toBe(2n * 10n ** 18n);
    expect(calls).toEqual([["one", "eth_getBalance", [ADDRESS, "latest"]]]);
  });

  it("the fee is within the cap when twice the next base fee plus the tip is at most the cap", async () => {
    const at = (base: bigint, tip: bigint, cap: bigint) => {
      const { port } = fakePort({ one: { eth_feeHistory: fees(base, tip) } });
      return baseAnchorSender(config(port, port, { maxFeePerGas: cap })).feeWithinCap();
    };
    expect(await at(100_000_000n, 2_000_000n, 202_000_000n)).toBe(true);
    expect(await at(100_000_000n, 2_000_000n, 201_999_999n)).toBe(false);
    // a tip under the floor counts as the floor
    expect(await at(100_000_000n, 0n, 200_000_000n + BASE_MIN_TIP)).toBe(true);
    expect(await at(100_000_000n, 0n, 200_000_000n + BASE_MIN_TIP - 1n)).toBe(false);
  });

  it("the nonce at finalized must be the same on both sources", async () => {
    const nonce = (a: string, b: string) => {
      const { port } = fakePort({
        one: { eth_getTransactionCount: () => ok(a) },
        two: { eth_getTransactionCount: () => ok(b) },
      });
      return baseAnchorSender(config(port, port)).finalizedNonce();
    };
    expect(await nonce("0x7", "0x7")).toBe(7n);
    await expect(nonce("0x7", "0x8")).rejects.toThrow(AnchorRpcError);
    await expect(nonce("0x7", "7")).rejects.toThrow(AnchorRpcError);
  });

  it("signs the record with the given nonce, a padded gas estimate and fees within the cap", async () => {
    const { port, calls } = fakePort({
      one: { eth_estimateGas: () => ok(hexq(21_704n)), eth_feeHistory: fees(200_000_000n, 3_000_000n) }, // prettier-ignore
    });
    const sender = baseAnchorSender(config(port, port, { maxFeePerGas: 500_000_000n }));
    const s = await sender.sign(RECORD, 9n);
    const raw = `0x${Buffer.from(s.rawTx).toString("hex")}`;
    expect(isBaseAnchorTransaction(raw, BASE, ADDRESS)).toBe(true);
    expect(s.txId).toMatch(/^0x[0-9a-f]{64}$/);
    expect([s.recentBlockhash, s.lastValidBlockHeight]).toEqual([null, null]);
    expect(calls[0]).toEqual(["one", "eth_estimateGas", [{ from: ADDRESS, to: ADDRESS, value: "0x0", data: DATA }]]); // prettier-ignore
    // fields: nonce 9, tip 3e6, max fee 2*base+tip = 403e6 (within the cap), gas 21704*1.2
    const { decodeEip1559 } = await import("./anchor-base-decode.js");
    expect(decodeEip1559(raw)).toEqual({ nonce: 9n, tip: 3_000_000n, maxFee: 403_000_000n, gas: 26_044n, data: DATA }); // prettier-ignore
  });

  it("a max fee at the cap is signed as it is; one above the cap is not signed, never clamped", async () => {
    const sign = async (base: bigint, tip: bigint, cap: bigint) => {
      const { port } = fakePort({ one: { eth_estimateGas: () => ok("0x5600"), eth_feeHistory: fees(base, tip) } }); // prettier-ignore
      const s = await baseAnchorSender(config(port, port, { maxFeePerGas: cap })).sign(RECORD, 0n);
      const { decodeEip1559 } = await import("./anchor-base-decode.js");
      return decodeEip1559(`0x${Buffer.from(s.rawTx).toString("hex")}`);
    };
    const M = 10n ** 6n;
    expect(await sign(100n * M, 50n * M, 250n * M)).toMatchObject({ tip: 50n * M, maxFee: 250n * M }); // prettier-ignore
    await expect(sign(100n * M, 50n * M, 250n * M - 1n)).rejects.toThrow("above_fee_cap");
    await expect(sign(120n * M, 1n, 120n * M)).rejects.toThrow("above_fee_cap");
  });

  it("an estimate below intrinsic gas, or a zero base fee, is no answer: nothing is signed", async () => {
    const at = (gas: bigint, base: bigint) => {
      const { port } = fakePort({ one: { eth_estimateGas: () => ok(hexq(gas)), eth_feeHistory: () => ok({ baseFeePerGas: ["0x0", hexq(base)], reward: [["0x1"]] }) } }); // prettier-ignore
      return baseAnchorSender(config(port, port)).sign(RECORD, 0n);
    };
    await expect(at(20_999n, 1n)).rejects.toThrow("eth_estimateGas: unusable");
    await expect(at(21_000n, 1n)).resolves.toBeDefined();
    await expect(at(21_000n, 0n)).rejects.toThrow("eth_feeHistory: unusable");
    const { port } = fakePort({ one: { eth_feeHistory: () => ok({ baseFeePerGas: ["0x0", "0x0"], reward: [["0x1"]] }) } }); // prettier-ignore
    await expect(baseAnchorSender(config(port, port)).feeWithinCap()).rejects.toThrow("unusable");
  });

  it("the two sources must be distinct", () => {
    const { port } = fakePort({});
    const [s] = twoSources();
    if (s === undefined) throw new Error("no source");
    expect(() => baseAnchorSender(config(port, port, { sources: [s, s] }))).toThrow(TypeError);
    expect(() => baseAnchorReader(config(port, port, { sources: [s, { ...s }] }))).toThrow(TypeError); // prettier-ignore
  });

  it("an estimate above MAX_ANCHOR_GAS is not signed; a padded one is capped at it", async () => {
    const at = async (gas: bigint) => {
      const { port } = fakePort({ one: { eth_estimateGas: () => ok(hexq(gas)), eth_feeHistory: fees(1n, 1n) } }); // prettier-ignore
      const s = await baseAnchorSender(config(port, port)).sign(RECORD, 0n);
      const { decodeEip1559 } = await import("./anchor-base-decode.js");
      return decodeEip1559(`0x${Buffer.from(s.rawTx).toString("hex")}`).gas;
    };
    expect(await at(MAX_ANCHOR_GAS - 1n)).toBe(MAX_ANCHOR_GAS);
    await expect(at(MAX_ANCHOR_GAS + 1n)).rejects.toThrow("above_max_gas");
    const { port } = fakePort({});
    await expect(baseAnchorSender(config(port, port)).sign(RECORD, null)).rejects.toThrow(
      TypeError,
    );
  });

  it("a signer's answer the send guard refuses is signer_mismatch, before anything is recorded (ADR-023a §3)", async () => {
    const { port } = fakePort({ one: { eth_estimateGas: () => ok("0x5600"), eth_feeHistory: fees(100n, 1n) } }); // prettier-ignore
    const local = localBaseSigner(KEY);
    const other = localBaseSigner(new Uint8Array(32).fill(6));
    const lying = (f: (fields: BaseAnchorFields) => Promise<SignedBaseAnchor>): BaseAnchorSigner => ({ address: ADDRESS, sign: f }); // prettier-ignore
    const sign = (signer: BaseAnchorSigner) => baseAnchorSender(config(port, port, { signer })).sign(RECORD, 3n); // prettier-ignore
    // the local signer passes; the same fields signed by another key, another chain, or a claimed
    // address or hash that is not the transaction's own, are refused
    await expect(sign(local)).resolves.toMatchObject({
      txId: expect.stringMatching(/^0x/) as unknown,
    });
    await expect(sign(lying((f) => other.sign(f).then((x) => ({ ...x, from: ADDRESS }))))).rejects.toThrow(new AnchorSignerError("signer_mismatch")); // prettier-ignore
    await expect(sign(lying((f) => local.sign({ ...f, network: "eip155:84532" })))).rejects.toThrow("signer_mismatch"); // prettier-ignore
    await expect(sign(lying((f) => local.sign(f).then((x) => ({ ...x, from: other.address }))))).rejects.toThrow("signer_mismatch"); // prettier-ignore
    await expect(sign(lying((f) => local.sign(f).then((x) => ({ ...x, hash: "0x12" }))))).rejects.toThrow("signer_mismatch"); // prettier-ignore
    await expect(sign(lying((f) => local.sign(f).then((x) => ({ ...x, hash: `0x${"ab".repeat(32)}` }))))).rejects.toThrow("signer_mismatch"); // prettier-ignore
    // a signer that cannot sign throws its own error, unchanged
    await expect(sign(lying(() => Promise.reject(new AnchorSignerError("signer_unavailable"))))).rejects.toThrow("signer_unavailable"); // prettier-ignore
    // a signer whose address is not an address is refused at set-up
    expect(() => baseAnchorSender(config(port, port, { signer: { ...local, address: ADDRESS.toUpperCase() } }))).toThrow("not an anchor address"); // prettier-ignore
  });

  it("the anchor key's valid anchor transaction of other fields than asked is signer_mismatch (ADR-023a §3)", async () => {
    const { port } = fakePort({ one: { eth_estimateGas: () => ok("0x5600"), eth_feeHistory: fees(100n, 1n) } }); // prettier-ignore
    const local = localBaseSigner(KEY);
    const sign = (change: (f: BaseAnchorFields) => BaseAnchorFields) =>
      baseAnchorSender(config(port, port, { signer: { address: ADDRESS, sign: (f) => local.sign(change(f)) } })).sign(RECORD, 3n); // prettier-ignore
    await expect(sign((f) => f)).resolves.toMatchObject({
      txId: expect.stringMatching(/^0x/) as unknown,
    });
    for (const change of [
      (f: BaseAnchorFields) => ({ ...f, nonce: f.nonce + 7n }),
      (f: BaseAnchorFields) => ({ ...f, maxFeePerGas: f.maxFeePerGas * 1000n }),
      (f: BaseAnchorFields) => ({ ...f, maxPriorityFeePerGas: f.maxPriorityFeePerGas + 1n }),
      (f: BaseAnchorFields) => ({ ...f, gasLimit: f.gasLimit + 1n }),
      (f: BaseAnchorFields) => ({
        ...f,
        data: `${f.data.slice(0, -2)}${f.data.endsWith("00") ? "01" : "00"}`,
      }),
    ])
      await expect(sign(change)).rejects.toThrow(new AnchorSignerError("signer_mismatch"));
  });

  it("sends the recorded bytes once, to the first source; anything but its own hash back throws", async () => {
    const rawTx = Uint8Array.of(2, 1, 2, 3);
    const send = (answer: ChainReadAnswer) => {
      const { port, calls } = fakePort({ one: { eth_sendRawTransaction: () => answer } });
      const r = baseAnchorSender(config(port, port)).send({ rawTx, txId: TX, recentBlockhash: null, lastValidBlockHeight: null }); // prettier-ignore
      return { r, calls };
    };
    const good = send(ok(TX));
    await expect(good.r).resolves.toBeUndefined();
    expect(good.calls).toEqual([["one", "eth_sendRawTransaction", ["0x02010203"]]]);
    const other = send(ok(`0x${"cc".repeat(32)}`));
    await expect(other.r).rejects.toThrow(AnchorRpcError);
    const none = send(down);
    await expect(none.r).rejects.toThrow("anchor rpc eth_sendRawTransaction: unreachable");
    expect(none.calls).toHaveLength(1);
  });
});

describe("baseAnchorReader", () => {
  const attempt = (o: Partial<AnchorOpenAttempt> = {}): AnchorOpenAttempt => ({
    attemptId: "00000000-0000-4000-8000-000000000001",
    attempt: 1,
    fromAddress: ADDRESS,
    txId: TX,
    nonce: 4n,
    lastValidBlockHeight: null,
    recordedAt: new Date("2026-12-17T00:00:00Z"),
    sentAt: new Date("2026-12-17T00:00:01Z"),
    lastState: "sent",
    ...o,
  });
  const BIG_FEE = 2n ** 60n;
  /** A source that has the transaction in block 0x10, finalized at `final`. */
  const has = (
    o: {
      status?: string;
      final?: string;
      hash?: string;
      reHash?: string;
      input?: string;
      from?: string;
      l1Fee?: string | null;
      time?: string;
      to?: string;
      value?: string;
      txHash?: string;
      txBlockHash?: string;
      receiptTx?: string;
    } = {},
  ): Script => ({
    // prettier-ignore
    eth_getTransactionReceipt: () =>
      ok({ transactionHash: o.receiptTx ?? TX, blockNumber: "0x10", blockHash: o.hash ?? BLOCK_HASH, status: o.status ?? "0x1", gasUsed: hexq(2n ** 30n), effectiveGasPrice: hexq(2n ** 30n - 1n), ...(o.l1Fee === null ? {} : { l1Fee: o.l1Fee ?? hexq(BIG_FEE - 2n ** 60n + 2n ** 30n) }) }), // prettier-ignore
    eth_getTransactionByHash: () =>
      ok({ hash: o.txHash ?? TX, blockHash: o.txBlockHash ?? o.hash ?? BLOCK_HASH, from: o.from ?? ADDRESS, to: o.to ?? o.from ?? ADDRESS, value: o.value ?? "0x0", input: o.input ?? DATA }), // prettier-ignore
    eth_getBlockByNumber: (p) =>
      p[0] === "finalized" ? ok({ number: o.final ?? "0x20" }) : ok({ number: "0x10", hash: o.reHash ?? o.hash ?? BLOCK_HASH, timestamp: o.time ?? "0x67609a04" }), // prettier-ignore
  });
  const absent = (nonce = "0x4"): Script => ({
    eth_getTransactionReceipt: () => ok(null),
    eth_getTransactionByHash: () => ok(null),
    eth_getTransactionCount: () => ok(nonce),
  });
  const read = (one: Script, two: Script, a = attempt()) => {
    const { port, calls } = fakePort({ one, two });
    return { r: baseAnchorReader(config(port, port)).read(a, RECORD), calls };
  };
  const fee = 2n ** 30n * (2n ** 30n - 1n) + 2n ** 30n;

  it("included: both sources agree on a final block with the record's data; fee is gas times price plus the L1 fee", async () => {
    expect(await read(has(), has()).r).toEqual({
      outcome: "included",
      failed: false,
      evidence: { block: 16, block_hash: BLOCK_HASH, block_time: "2024-12-16T21:22:12.000Z", read_at: "2026-12-17T00:17:00.000Z", sources: ["one", "two"] }, // prettier-ignore
      feePaid: fee,
    });
  });

  it("reverted on both: included with failed; a different status on each: sources_disagree", async () => {
    expect(await read(has({ status: "0x0" }), has({ status: "0x0" })).r).toMatchObject({ outcome: "included", failed: true }); // prettier-ignore
    expect(await read(has({ status: "0x0" }), has()).r).toEqual({ outcome: "sources_disagree" });
  });

  it("not final, or the block re-read by number has another hash: read again", async () => {
    expect(await read(has({ final: "0xf" }), has()).r).toEqual({ outcome: "not_found" });
    expect(await read(has(), has({ reHash: `0x${"cc".repeat(32)}` })).r).toEqual({ outcome: "not_found" }); // prettier-ignore
    expect(await read(has(), has({ time: "0x67609a05" })).r).toEqual({ outcome: "not_found" });
  });

  it("another block, another fee, other data or on one source only: sources_disagree", async () => {
    const other = `0x${"cc".repeat(32)}`;
    expect(await read(has({ hash: other }), has()).r).toEqual({ outcome: "sources_disagree" });
    expect(await read(has({ l1Fee: "0x1" }), has()).r).toEqual({ outcome: "sources_disagree" });
    const wrong = baseRecordData({ ...RECORD, treeSize: 128 });
    expect(await read(has({ input: wrong }), has({ input: wrong })).r).toEqual({ outcome: "sources_disagree" }); // prettier-ignore
    expect(await read(has(), absent()).r).toEqual({ outcome: "sources_disagree" });
    const elsewhere = `0x${"ef".repeat(20)}`;
    expect(await read(has(), has(), attempt({ fromAddress: elsewhere })).r).toEqual({ outcome: "sources_disagree" }); // prettier-ignore
    // an attempt of another address is never this wallet's anchor, even when the chain agrees
    expect(await read(has({ from: elsewhere }), has({ from: elsewhere }), attempt({ fromAddress: elsewhere })).r).toEqual({ outcome: "sources_disagree" }); // prettier-ignore
  });

  it("each field of the transaction must be the record's own, on both sources", async () => {
    const other = `0x${"cc".repeat(32)}`;
    const elsewhere = `0x${"ef".repeat(20)}`;
    for (const o of [
      { from: elsewhere, to: ADDRESS },
      { to: elsewhere },
      { value: "0x1" },
      { txHash: other },
      { txBlockHash: other },
    ])
      // prettier-ignore
      expect(await read(has(o), has(o)).r).toEqual({ outcome: "sources_disagree" });
    // a receipt of another transaction, or one without the L1 fee, is no answer
    expect(await read(has({ receiptTx: other }), has({ receiptTx: other })).r).toEqual({ outcome: "not_found" }); // prettier-ignore
    expect(await read(has({ l1Fee: null }), has({ l1Fee: null })).r).toEqual({ outcome: "not_found" }); // prettier-ignore
    // the transaction's block at finalized is final
    expect(await read(has({ final: "0x10" }), has({ final: "0x10" })).r).toMatchObject({ outcome: "included" }); // prettier-ignore
  });

  it("seen on neither: nonce_used only when both sources' nonce at finalized is above the attempt's", async () => {
    expect(await read(absent("0x5"), absent("0x5")).r).toEqual({ outcome: "nonce_used" });
    expect(await read(absent("0x5"), absent("0x4")).r).toEqual({ outcome: "not_found" });
    expect(await read(absent("0x4"), absent("0x5")).r).toEqual({ outcome: "not_found" });
    expect(await read(absent("0x4"), absent("0x4")).r).toEqual({ outcome: "not_found" });
    const { r, calls } = read(absent("0x5"), absent("0x5"));
    await r;
    expect(calls.filter((c) => c[1] === "eth_getTransactionCount").map((c) => c[2])).toEqual([[ADDRESS, "finalized"], [ADDRESS, "finalized"]]); // prettier-ignore
    // the nonce first, then the transaction looked up again on both, by receipt and by hash
    expect(calls.map((c) => c[1]).slice(2)).toEqual(["eth_getTransactionCount", "eth_getTransactionCount", "eth_getTransactionReceipt", "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_getTransactionByHash"]); // prettier-ignore
  });

  it("a nonce past the attempt but the transaction found on the second look, on either source: not used", async () => {
    const late = (n: number, method: string): Script => {
      let k = 0;
      return { ...absent("0x5"), [method]: () => (++k >= n ? ok({ transactionHash: TX, hash: TX }) : ok(null)) }; // prettier-ignore
    };
    expect(await read(late(2, "eth_getTransactionReceipt"), absent("0x5")).r).toEqual({ outcome: "not_found" }); // prettier-ignore
    expect(await read(absent("0x5"), late(2, "eth_getTransactionReceipt")).r).toEqual({ outcome: "not_found" }); // prettier-ignore
    expect(await read(late(1, "eth_getTransactionByHash"), absent("0x5")).r).toEqual({ outcome: "not_found" }); // prettier-ignore
    expect(await read(absent("0x5"), late(1, "eth_getTransactionByHash")).r).toEqual({ outcome: "not_found" }); // prettier-ignore
    expect(await read({ ...absent("0x5"), eth_getTransactionByHash: () => down }, absent("0x5")).r).toEqual({ outcome: "not_found" }); // prettier-ignore
  });

  it("a source that does not answer, or answers out of form, never gives an outcome", async () => {
    expect(await read({}, has()).r).toEqual({ outcome: "not_found" });
    expect(await read(absent("0x5"), {}).r).toEqual({ outcome: "not_found" });
    expect(await read({ ...absent("0x5"), eth_getTransactionCount: () => down }, absent("0x5")).r).toEqual({ outcome: "not_found" }); // prettier-ignore
    expect(await read(has({ status: "0x2" }), has({ status: "0x2" })).r).toEqual({ outcome: "not_found" }); // prettier-ignore
    expect(await read({ ...has(), eth_getTransactionReceipt: () => ok({ transactionHash: TX }) }, has()).r).toEqual({ outcome: "not_found" }); // prettier-ignore
  });
});

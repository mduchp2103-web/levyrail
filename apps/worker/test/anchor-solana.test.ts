// The Solana side of anchoring (ADR-023 §5.1–§5.3) against fake ports: each source answers per
// method from a script, and every call is kept. No network and no database.
import {
  type ChainCall,
  type ChainReadAnswer,
  type ChainSource,
  MEMO_PROGRAM,
  isSolanaAnchorTransaction,
  loadChainSources,
  solanaAnchorAddress,
  solanaAnchorSignature,
} from "@levyrail/connectors-verified/chain";
import type { AnchorOpenAttempt } from "@levyrail/db";
import { describe, expect, it } from "vitest";
import { AnchorRpcError } from "../src/anchor-base.js";
import {
  type SolanaAnchorConfig,
  solanaAnchorReader,
  solanaAnchorSender,
  solanaRecordMemo,
} from "../src/anchor-solana.js";
import type { ChainRpcPort } from "../src/chain-rpc.js";

const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SEED = new Uint8Array(32).fill(3);
const ADDRESS = solanaAnchorAddress(SEED);
const ROOT = new Uint8Array(32).map((_, i) => 255 - i);
const RECORD = { period: "2026-12-16", treeSize: 64, root: ROOT };
const MEMO = solanaRecordMemo(RECORD);
const SIG = "5".repeat(88);
const BLOCKHASH = "1".repeat(32);
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

type Script = Record<string, (params: readonly unknown[]) => ChainReadAnswer>;
const ok = (value: unknown): ChainReadAnswer => ({ result: "ok", value });
const down: ChainReadAnswer = { result: "unavailable", code: "unreachable" };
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
    LEVYRAIL_CHAIN_RPC_SOLANA_1: "one|https://one.test/k",
    LEVYRAIL_CHAIN_RPC_SOLANA_2: "two|https://two.test/k",
  }).sources[SOLANA] ?? [];
const config = (
  send: ChainRpcPort,
  read: ChainRpcPort,
  o: Partial<SolanaAnchorConfig> = {},
): SolanaAnchorConfig => ({
  // prettier-ignore
  chain: SOLANA,
  seed: SEED,
  minBalance: 1_000_000n,
  computeUnitLimit: 1_000n,
  computeUnitPrice: 5_000n,
  sources: twoSources(),
  send,
  read,
  now: () => new Date("2026-12-17T00:17:00.000Z"),
  ...o,
});

describe("solanaRecordMemo", () => {
  it("is LRA1, the day, the tree size in decimal and the root in lower-case hex", () => {
    expect(MEMO).toBe(`LRA1:20261216:64:${Buffer.from(ROOT).toString("hex")}`);
    expect(() => solanaRecordMemo({ ...RECORD, root: new Uint8Array(3) })).toThrow(TypeError);
  });
});

describe("solanaAnchorSender", () => {
  it("needs two sources of the network and bounded compute settings", () => {
    const { port } = fakePort({});
    expect(() => solanaAnchorSender(config(port, port, { sources: twoSources().slice(1) }))).toThrow(TypeError); // prettier-ignore
    expect(() => solanaAnchorSender(config(port, port, { computeUnitLimit: 100_001n }))).toThrow(TypeError); // prettier-ignore
    expect(() => solanaAnchorSender(config(port, port, { computeUnitPrice: 0n }))).toThrow(TypeError); // prettier-ignore
    expect(() => solanaAnchorSender(config(port, port, { computeUnitPrice: 1_000_001n }))).toThrow(TypeError); // prettier-ignore
    const s = solanaAnchorSender(config(port, port));
    expect([s.address, s.family]).toEqual([ADDRESS, "solana"]);
  });

  it("the balance at finalized as a bigint; a number past 2^53 is not read", async () => {
    const at = (v: unknown) => {
      const { port, calls } = fakePort({ one: { getBalance: () => ok({ context: { slot: 1 }, value: v }) } }); // prettier-ignore
      return { r: solanaAnchorSender(config(port, port)).balance(), calls };
    };
    const good = at(2_500_000_000);
    expect(await good.r).toBe(2_500_000_000n);
    expect(good.calls).toEqual([["one", "getBalance", [ADDRESS, { commitment: "finalized" }]]]);
    await expect(at(2 ** 53).r).rejects.toThrow(AnchorRpcError);
    await expect(at("5").r).rejects.toThrow(AnchorRpcError);
  });

  it("no nonce, and the fee is the configured one", async () => {
    const { port, calls } = fakePort({});
    const s = solanaAnchorSender(config(port, port));
    expect([await s.finalizedNonce(), await s.feeWithinCap()]).toEqual([null, true]);
    expect(calls).toEqual([]);
    await expect(s.sign(RECORD, 1n)).rejects.toThrow(TypeError);
  });

  it("signs the memo with a finalized blockhash and keeps the blockhash and its last valid height", async () => {
    const { port, calls } = fakePort({
      one: { getLatestBlockhash: () => ok({ context: { slot: 9 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 300_000_150 } }) }, // prettier-ignore
    });
    const signed = await solanaAnchorSender(config(port, port)).sign(RECORD, null);
    const b64 = Buffer.from(signed.rawTx).toString("base64");
    expect(isSolanaAnchorTransaction(b64, ADDRESS)).toBe(true);
    expect(signed.txId).toBe(solanaAnchorSignature(b64, ADDRESS));
    expect([signed.recentBlockhash, signed.lastValidBlockHeight]).toEqual([
      BLOCKHASH,
      300_000_150n,
    ]);
    expect(calls).toEqual([["one", "getLatestBlockhash", [{ commitment: "finalized" }]]]);
  });

  it("a blockhash answer out of form is not signed", async () => {
    const at = (value: unknown) => {
      const { port } = fakePort({ one: { getLatestBlockhash: () => ok({ value }) } });
      return solanaAnchorSender(config(port, port)).sign(RECORD, null);
    };
    await expect(at({ blockhash: BLOCKHASH })).rejects.toThrow(AnchorRpcError);
    await expect(at({ blockhash: BLOCKHASH, lastValidBlockHeight: 1.5 })).rejects.toThrow(AnchorRpcError); // prettier-ignore
    await expect(at(null)).rejects.toThrow(AnchorRpcError);
  });

  it("sends once to the first source with preflight and no node resend; anything but its own signature throws", async () => {
    const rawTx = Uint8Array.of(1, 2, 3);
    const send = (answer: ChainReadAnswer) => {
      const { port, calls } = fakePort({ one: { sendTransaction: () => answer } });
      const r = solanaAnchorSender(config(port, port)).send({ rawTx, txId: SIG, recentBlockhash: BLOCKHASH, lastValidBlockHeight: 1n }); // prettier-ignore
      return { r, calls };
    };
    const good = send(ok(SIG));
    await expect(good.r).resolves.toBeUndefined();
    expect(good.calls).toEqual([["one", "sendTransaction", ["AQID", { encoding: "base64", skipPreflight: false, maxRetries: 0 }]]]); // prettier-ignore
    await expect(send(ok("4".repeat(88))).r).rejects.toThrow(AnchorRpcError);
    const none = send({ result: "unavailable", code: "unusable", rpc_code: -32002 });
    await expect(none.r).rejects.toThrow(AnchorRpcError);
    expect(none.calls).toHaveLength(1);
  });
});

describe("solanaAnchorReader", () => {
  const attempt = (o: Partial<AnchorOpenAttempt> = {}): AnchorOpenAttempt => ({
    attemptId: "00000000-0000-4000-8000-000000000002",
    attempt: 1,
    fromAddress: ADDRESS,
    txId: SIG,
    nonce: null,
    lastValidBlockHeight: 1000n,
    recordedAt: new Date("2026-12-17T00:00:00Z"),
    sentAt: new Date("2026-12-17T00:00:01Z"),
    lastState: "sent",
    ...o,
  });
  type Opts = { status?: string; err?: unknown; slot?: number; fee?: unknown; memo?: string; payer?: string; extra?: boolean;
    statusSlot?: number;
    feePayerSigns?: boolean; time?: number }; // prettier-ignore
  /** A source that has the signature in slot 300 000 123. */
  const has = (o: Opts = {}): Script => ({
    getSignatureStatuses: () => ok({ context: { slot: 1 }, value: [{ slot: o.statusSlot ?? o.slot ?? 300_000_123, confirmationStatus: o.status ?? "finalized", err: o.err ?? null }] }), // prettier-ignore
    getTransaction: () =>
      ok({
        slot: o.slot ?? 300_000_123,
        blockTime: o.time ?? 1_765_843_264,
        meta: { err: o.err ?? null, fee: o.fee ?? 10_005 },
        transaction: {
          message: {
            accountKeys: [
              { pubkey: o.payer ?? ADDRESS, signer: o.feePayerSigns ?? true, writable: true },
              ...(o.feePayerSigns === false
                ? [{ pubkey: "9".repeat(44), signer: true, writable: false }]
                : []),
            ],
            instructions: [
              { programId: COMPUTE_BUDGET, data: "x", accounts: [] },
              { programId: MEMO_PROGRAM, program: "spl-memo", parsed: o.memo ?? MEMO },
              ...(o.extra === true ? [{ programId: MEMO_PROGRAM, parsed: "other" }] : []),
            ],
          },
        },
      }),
  });
  const absent = (height: number): Script => ({
    getSignatureStatuses: () => ok({ context: { slot: 1 }, value: [null] }),
    getBlockHeight: () => ok(height),
  });
  const read = (one: Script, two: Script, a = attempt()) => {
    const { port, calls } = fakePort({ one, two });
    return { r: solanaAnchorReader(config(port, port)).read(a, RECORD), calls };
  };

  it("included: both finalized in one slot with the record's memo from the anchor key; reads as the ADR asks", async () => {
    const { r, calls } = read(has(), has());
    expect(await r).toEqual({
      outcome: "included",
      failed: false,
      evidence: { block: 300_000_123, block_time: "2025-12-16T00:01:04.000Z", read_at: "2026-12-17T00:17:00.000Z", sources: ["one", "two"] }, // prettier-ignore
      feePaid: 10_005n,
    });
    expect(calls.filter((c) => c[0] === "one").map((c) => [c[1], c[2]])).toEqual([
      ["getSignatureStatuses", [[SIG], { searchTransactionHistory: true }]],
      ["getTransaction", [SIG, { commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]], // prettier-ignore
    ]);
  });

  it("an error in the transaction on both: included with failed (the job alerts, never anchors)", async () => {
    const err = { InstructionError: [1, "Custom"] };
    expect(await read(has({ err }), has({ err })).r).toMatchObject({ outcome: "included", failed: true }); // prettier-ignore
  });

  it("another slot, fee or time, another memo, another payer, a second instruction: sources_disagree", async () => {
    for (const o of [{ slot: 300_000_124 }, { fee: 5000 }, { time: 1_765_843_265 }] as Opts[])
      expect(await read(has(o), has()).r).toEqual({ outcome: "sources_disagree" });
    const memo = solanaRecordMemo({ ...RECORD, treeSize: 128 });
    for (const o of [
      { memo },
      { payer: "9".repeat(44) },
      { extra: true },
      { feePayerSigns: false },
      { statusSlot: 300_000_122 },
    ] as Opts[])
      expect(await read(has(o), has(o)).r).toEqual({ outcome: "sources_disagree" });
    expect(await read(has(), absent(2000)).r).toEqual({ outcome: "sources_disagree" });
  });

  it("not yet finalized on a source, or a fee past 2^53: read again", async () => {
    expect(await read(has({ status: "confirmed" }), has()).r).toEqual({ outcome: "not_found" });
    expect(await read(has({ fee: 2 ** 53 }), has({ fee: 2 ** 53 })).r).toEqual({ outcome: "not_found" }); // prettier-ignore
  });

  it("expired only when neither knows the signature and both finalized heights are past the last valid one", async () => {
    expect(await read(absent(1002), absent(1001)).r).toEqual({
      outcome: "expired",
      evidence: { finalized_block_height: 1001, signature_found: false, sources: ["one", "two"] },
    });
    expect(await read(absent(1002), absent(1000)).r).toEqual({ outcome: "not_found" });
    expect(await read(absent(1002), {}).r).toEqual({ outcome: "not_found" });
    expect(await read(absent(1002), has({ status: "processed" })).r).toEqual({ outcome: "sources_disagree" }); // prettier-ignore
    expect(await read(absent(1002), absent(1002), attempt({ lastValidBlockHeight: null })).r).toEqual({ outcome: "not_found" }); // prettier-ignore
  });

  it("a source that does not answer or answers out of form settles nothing", async () => {
    expect(await read({}, has()).r).toEqual({ outcome: "not_found" });
    expect(await read({ ...has(), getTransaction: () => ok(null) }, has()).r).toEqual({ outcome: "not_found" }); // prettier-ignore
    expect(await read({ getSignatureStatuses: () => ok({ value: [] }) }, has()).r).toEqual({ outcome: "not_found" }); // prettier-ignore
    expect(await read({ ...absent(5000), getBlockHeight: () => ok(1.5) }, absent(5000)).r).toEqual({ outcome: "not_found" }); // prettier-ignore
  });
});

// The Base side of anchoring (ADR-023 §5.1–§5.3): the sender over the `anchor_send` port and the
// reader over `chain_read`, for `eip155:8453` or `eip155:84532`. Every amount is a `bigint` in wei
// (rule 1). The sender sends once, to the network's first source, and never again: an answer that
// is not the node's acceptance throws, and the send job records the attempt as sent with no answer
// (rule 5). The reader decides `included` only when both sources show the same transaction, with
// the record's own data, in the same block at or below `finalized` (§5.2); anything less is read
// again. No URL reaches an error: errors name the method and the port's fixed code only.
import {
  ANCHOR_EVM_CHAIN_IDS,
  type ChainSource,
  MAX_ANCHOR_GAS,
  baseAnchorAddress,
  signBaseAnchor,
} from "@levyrail/connectors-verified/chain";
import type { AnchorEvidence, AnchorOpenAttempt } from "@levyrail/db";
import type { AnchorChainReader, AnchorRead } from "./anchor-check-job.js";
import type {
  AnchorChainSender,
  AnchorRecordFields,
  SignedAnchorAttempt,
} from "./anchor-send-job.js";
import type { ChainRpcPort } from "./chain-rpc.js";

/** A port answer that is not a usable result; the message names the method and code only. */
export class AnchorRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
  ) {
    super(`anchor rpc ${method}: ${code}`);
    this.name = "AnchorRpcError";
  }
}

export interface BaseAnchorConfig {
  /** `eip155:8453` or `eip155:84532`. */
  readonly chain: string;
  /** The 32-byte anchor key (`LEVYRAIL_ANCHOR_KEY_BASE`). */
  readonly key: Uint8Array;
  /** `LEVYRAIL_ANCHOR_MIN_BALANCE_BASE`, wei. */
  readonly minBalance: bigint;
  /** `LEVYRAIL_ANCHOR_MAX_FEE_PER_GAS_BASE`, wei per gas, at least 1. */
  readonly maxFeePerGas: bigint;
  /** The network's configured sources, `_1` first (ADR-019 §2.6). */
  readonly sources: readonly ChainSource[];
  /** `anchorSendPort(address)`. */
  readonly send: ChainRpcPort;
  /** `chainReadPort()`. */
  readonly read: ChainRpcPort;
  readonly now?: () => Date;
}

const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]{0,63})$/;
const HASH = /^0x[0-9a-f]{64}$/;
/** The lowest tip offered, wei: a zero tip may wait behind every other transaction. */
export const BASE_MIN_TIP = 1_000_000n;

const quantity = (x: unknown): bigint | null =>
  typeof x === "string" && QUANTITY.test(x) ? BigInt(x) : null;
const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(""); // prettier-ignore
const fromHex = (h: string): Uint8Array => Uint8Array.from(Buffer.from(h.slice(2), "hex"));

/** The 44 bytes of §5.1 as `0x` hex: "LRA1" ‖ YYYYMMDD ‖ tree size ‖ root (big-endian). */
export const baseRecordData = (r: AnchorRecordFields): string => {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(r.period)) throw new TypeError("period is YYYY-MM-DD");
  if (!(r.root instanceof Uint8Array) || r.root.length !== 32) throw new TypeError("root is 32 bytes"); // prettier-ignore
  if (!Number.isInteger(r.treeSize) || r.treeSize < 0 || r.treeSize > 0xffffffff)
    throw new TypeError("tree size is a uint32");
  const out = new Uint8Array(44);
  out.set([0x4c, 0x52, 0x41, 0x31]);
  const view = new DataView(out.buffer);
  view.setUint32(4, Number(r.period.replaceAll("-", "")));
  view.setUint32(8, r.treeSize);
  out.set(r.root, 12);
  return `0x${hexOf(out)}`;
};

const result = async (
  port: ChainRpcPort,
  source: ChainSource,
  method: string,
  params: readonly unknown[],
): Promise<unknown> => {
  const a = await port(source, { method, params });
  if (a.result !== "ok") throw new AnchorRpcError(method, a.code);
  return a.value;
};
const quantityOf = async (
  port: ChainRpcPort,
  source: ChainSource,
  method: string,
  params: readonly unknown[],
): Promise<bigint> => {
  const q = quantity(await result(port, source, method, params));
  if (q === null) throw new AnchorRpcError(method, "unusable");
  return q;
};

const checked = (c: BaseAnchorConfig) => {
  if (!Object.hasOwn(ANCHOR_EVM_CHAIN_IDS, c.chain)) throw new TypeError("not an anchoring EVM network"); // prettier-ignore
  if (c.sources.length !== 2 || c.sources.some((s) => s.network !== c.chain || s.family !== "evm"))
    throw new TypeError("Base anchoring needs the network's two sources");
  if (c.minBalance < 0n || c.maxFeePerGas < 1n) throw new TypeError("fee limits out of range");
  const [first, second] = c.sources as [ChainSource, ChainSource];
  return { first, second, address: baseAnchorAddress(c.key) };
};

/** The fees of one send: the next block's base fee doubled plus the median tip (EIP-1559). */
const feesOf = async (c: BaseAnchorConfig, s: ChainSource) => {
  const h = await result(c.send, s, "eth_feeHistory", ["0x1", "latest", [50]]);
  if (!isRecord(h) || !Array.isArray(h.baseFeePerGas) || !Array.isArray(h.reward))
    throw new AnchorRpcError("eth_feeHistory", "unusable");
  const base = quantity(h.baseFeePerGas.at(-1));
  const row: unknown = h.reward[0];
  const tip = Array.isArray(row) ? quantity(row[0]) : null;
  if (base === null || tip === null) throw new AnchorRpcError("eth_feeHistory", "unusable");
  const t = tip < BASE_MIN_TIP ? BASE_MIN_TIP : tip;
  return { base, tip: t, maxFee: 2n * base + t };
};

export const baseAnchorSender = (c: BaseAnchorConfig): AnchorChainSender => {
  const { first, second, address } = checked(c);
  return Object.freeze({
    chain: c.chain,
    family: "evm" as const,
    address,
    minBalance: c.minBalance,
    balance: () => quantityOf(c.send, first, "eth_getBalance", [address, "latest"]),
    feeWithinCap: async () => (await feesOf(c, first)).maxFee <= c.maxFeePerGas,
    async finalizedNonce() {
      const params = [address, "finalized"];
      const [a, b] = await Promise.all([
        quantityOf(c.send, first, "eth_getTransactionCount", params),
        quantityOf(c.send, second, "eth_getTransactionCount", params),
      ]);
      if (a !== b) throw new AnchorRpcError("eth_getTransactionCount", "sources_disagree");
      return a;
    },
    async sign(record: AnchorRecordFields, nonce: bigint | null): Promise<SignedAnchorAttempt> {
      if (nonce === null) throw new TypeError("a Base attempt needs its nonce");
      const data = baseRecordData(record);
      const tx = { from: address, to: address, value: "0x0", data };
      const gas = await quantityOf(c.send, first, "eth_estimateGas", [tx]);
      if (gas > MAX_ANCHOR_GAS) throw new AnchorRpcError("eth_estimateGas", "above_max_gas");
      const padded = gas + gas / 5n;
      const gasLimit = padded > MAX_ANCHOR_GAS ? MAX_ANCHOR_GAS : padded;
      const f = await feesOf(c, first);
      // never above the cap; a base fee above it now is a fee_cap at the next try
      if (f.base >= c.maxFeePerGas) throw new AnchorRpcError("eth_feeHistory", "above_fee_cap");
      const maxFeePerGas = f.maxFee > c.maxFeePerGas ? c.maxFeePerGas : f.maxFee;
      const tip = f.tip > maxFeePerGas - f.base ? maxFeePerGas - f.base : f.tip;
      const s = signBaseAnchor(
        { network: c.chain, nonce, maxPriorityFeePerGas: tip, maxFeePerGas, gasLimit, data },
        c.key,
      );
      return { rawTx: fromHex(s.raw), txId: s.hash, recentBlockhash: null, lastValidBlockHeight: null }; // prettier-ignore
    },
    async send(signed: SignedAnchorAttempt): Promise<void> {
      const hash = await result(c.send, first, "eth_sendRawTransaction", [`0x${hexOf(signed.rawTx)}`]); // prettier-ignore
      if (hash !== signed.txId) throw new AnchorRpcError("eth_sendRawTransaction", "unusable");
    },
  });
};

/** What one source shows of one attempt. */
type Seen =
  | { readonly kind: "unusable" }
  | { readonly kind: "absent" }
  | {
      readonly kind: "seen";
      readonly final: boolean;
      readonly block: bigint;
      readonly blockHash: string;
      readonly blockTime: number;
      readonly ok: boolean;
      readonly fee: bigint;
      readonly dataOk: boolean;
    };

const seenOn = async (
  c: BaseAnchorConfig,
  s: ChainSource,
  address: string,
  txId: string,
  data: string,
): Promise<Seen> => {
  try {
    const r = await result(c.read, s, "eth_getTransactionReceipt", [txId]);
    if (r === null) return { kind: "absent" };
    if (!isRecord(r) || r.transactionHash !== txId) return { kind: "unusable" };
    const block = quantity(r.blockNumber);
    const status = r.status;
    const gasUsed = quantity(r.gasUsed);
    const price = quantity(r.effectiveGasPrice);
    const l1Fee = quantity(r.l1Fee);
    const blockHash = r.blockHash;
    if (block === null || gasUsed === null || price === null || l1Fee === null) return { kind: "unusable" }; // prettier-ignore
    if (typeof blockHash !== "string" || !HASH.test(blockHash) || (status !== "0x1" && status !== "0x0")) return { kind: "unusable" }; // prettier-ignore
    const tx = await result(c.read, s, "eth_getTransactionByHash", [txId]);
    if (!isRecord(tx)) return { kind: "unusable" };
    const dataOk =
      tx.hash === txId &&
      tx.blockHash === blockHash &&
      tx.from === address &&
      tx.to === address &&
      quantity(tx.value) === 0n &&
      tx.input === data;
    const fin = await result(c.read, s, "eth_getBlockByNumber", ["finalized", false]);
    const at = await result(c.read, s, "eth_getBlockByNumber", [`0x${block.toString(16)}`, false]);
    if (!isRecord(fin) || !isRecord(at)) return { kind: "unusable" };
    const finalNumber = quantity(fin.number);
    const time = quantity(at.timestamp);
    if (finalNumber === null || time === null || time > 253_402_300_799n) return { kind: "unusable" }; // prettier-ignore
    return {
      kind: "seen",
      final: block <= finalNumber && at.hash === blockHash,
      block,
      blockHash,
      blockTime: Number(time),
      ok: status === "0x1",
      fee: gasUsed * price + l1Fee,
      dataOk,
    };
  } catch (e) {
    if (e instanceof AnchorRpcError) return { kind: "unusable" };
    throw e;
  }
};

export const baseAnchorReader = (c: BaseAnchorConfig): AnchorChainReader => {
  const { first, second, address } = checked(c);
  const now = c.now ?? (() => new Date());
  return Object.freeze({
    chain: c.chain,
    family: "evm" as const,
    async read(attempt: AnchorOpenAttempt, record: AnchorRecordFields): Promise<AnchorRead> {
      const data = baseRecordData(record);
      const from = attempt.fromAddress;
      const [a, b] = await Promise.all([
        seenOn(c, first, from, attempt.txId, data),
        seenOn(c, second, from, attempt.txId, data),
      ]);
      if (a.kind === "seen" && b.kind === "seen") {
        const same =
          a.block === b.block && a.blockHash === b.blockHash && a.ok === b.ok && a.fee === b.fee;
        if (!same || !a.dataOk || !b.dataOk || from !== address) return { outcome: "sources_disagree" }; // prettier-ignore
        if (!a.final || !b.final || a.blockTime !== b.blockTime) return { outcome: "not_found" };
        if (a.block > BigInt(Number.MAX_SAFE_INTEGER)) return { outcome: "sources_disagree" };
        const evidence: AnchorEvidence = {
          block: Number(a.block),
          block_hash: a.blockHash,
          block_time: new Date(a.blockTime * 1000).toISOString(),
          read_at: now().toISOString(),
          sources: [first.label, second.label],
        };
        return { outcome: "included", failed: !a.ok, evidence, feePaid: a.fee };
      }
      // seen on one and missing on the other; an unusable source settles nothing
      if ((a.kind === "seen" && b.kind === "absent") || (a.kind === "absent" && b.kind === "seen"))
        return { outcome: "sources_disagree" };
      if (a.kind !== "absent" || b.kind !== "absent" || attempt.nonce === null) return { outcome: "not_found" }; // prettier-ignore
      // seen on neither: the nonce at finalized above the attempt's on both means it can never land
      try {
        const params = [from, "finalized"];
        const [na, nb] = await Promise.all([
          quantityOf(c.send, first, "eth_getTransactionCount", params),
          quantityOf(c.send, second, "eth_getTransactionCount", params),
        ]);
        return na > attempt.nonce && nb > attempt.nonce ? { outcome: "nonce_used" } : { outcome: "not_found" }; // prettier-ignore
      } catch (e) {
        if (e instanceof AnchorRpcError) return { outcome: "not_found" };
        throw e;
      }
    },
  });
};

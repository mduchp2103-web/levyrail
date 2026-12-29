// The Base side of anchoring (ADR-023 §5.1–§5.3): the sender over the `anchor_send` port and the
// reader over `chain_read`, for `eip155:8453` or `eip155:84532`. Every amount is a `bigint` in wei
// (rule 1). The sender sends once, to the network's first source, and never again: an answer that
// is not the node's acceptance throws, and the send job records the attempt as sent with no answer
// (rule 5). The reader decides `included` only when both sources show the same transaction, with
// the record's own data, in the same block at or below `finalized` (§5.2); anything less is read
// again. No URL reaches an error: errors name the method and the port's fixed code only.
import {
  ANCHOR_EVM_CHAIN_IDS,
  type BaseAnchorFields,
  type ChainSource,
  MAX_ANCHOR_GAS,
  type SignedBaseAnchor,
  baseAnchorAddress,
  baseAnchorWithSignatureOf,
  baseTransactionHash,
  isBaseAnchorTransaction,
  signBaseAnchor,
} from "@levyrail/connectors-verified/chain";
import type { AnchorEvidence, AnchorOpenAttempt } from "@levyrail/db";
import type { AnchorChainReader, AnchorRead } from "./anchor-check-job.js";
import {
  type AnchorChainSender,
  type AnchorRecordFields,
  AnchorSignerError,
  type SignedAnchorAttempt,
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

/**
 * Who signs a Base anchor transaction (ADR-023a §4): the local key, or a CDP server wallet. The
 * sender builds the fields (nonce, fees, gas, record) and never lets the signer choose them; what
 * comes back is checked by the send path's guard before anything is recorded.
 */
export interface BaseAnchorSigner {
  /** The anchor address, `0x` and 40 lower-case hex digits. */
  readonly address: string;
  /** The signed transaction of exactly `fields`; throws when it cannot sign (nothing recorded). */
  sign(fields: BaseAnchorFields): Promise<SignedBaseAnchor>;
}

/** The signer of `LEVYRAIL_ANCHOR_KEY_BASE`: signs in this process (ADR-023 §5.3 item 1). */
export const localBaseSigner = (key: Uint8Array): BaseAnchorSigner => {
  const address = baseAnchorAddress(key); // a key out of the curve's range throws here
  return Object.freeze({
    address,
    sign: (fields: BaseAnchorFields) => Promise.resolve(signBaseAnchor(fields, key)),
  });
};

export interface BaseAnchorConfig {
  /** `eip155:8453` or `eip155:84532`. */
  readonly chain: string;
  /** Signs each anchor transaction (ADR-023a §4); its address is the anchor address. */
  readonly signer: BaseAnchorSigner;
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
const ADDRESS = /^0x[0-9a-f]{40}$/;
/** The lowest tip offered, wei: a zero tip may wait behind every other transaction. */
export const BASE_MIN_TIP = 1_000_000n;
/** The intrinsic gas of any transaction; an estimate below it is no answer. */
export const BASE_INTRINSIC_GAS = 21_000n;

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
  if (first === second || first.label === second.label)
    throw new TypeError("Base anchoring needs two independent sources");
  const address = c.signer.address;
  if (typeof address !== "string" || !ADDRESS.test(address)) throw new TypeError("not an anchor address"); // prettier-ignore
  return { first, second, address };
};

/** The fees of one send: the next block's base fee doubled plus the median tip (EIP-1559). */
const feesOf = async (c: BaseAnchorConfig, s: ChainSource) => {
  const h = await result(c.send, s, "eth_feeHistory", ["0x1", "latest", [50]]);
  if (!isRecord(h) || !Array.isArray(h.baseFeePerGas) || !Array.isArray(h.reward))
    throw new AnchorRpcError("eth_feeHistory", "unusable");
  const base = quantity(h.baseFeePerGas.at(-1));
  const row: unknown = h.reward[0];
  const tip = Array.isArray(row) ? quantity(row[0]) : null;
  // a zero base fee is no Base answer: a send priced on it would never be mined
  if (base === null || tip === null || base === 0n) throw new AnchorRpcError("eth_feeHistory", "unusable"); // prettier-ignore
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
      // below a transfer's intrinsic gas: no node would take it, and the nonce would be stuck
      if (gas < BASE_INTRINSIC_GAS) throw new AnchorRpcError("eth_estimateGas", "unusable");
      const padded = gas + gas / 5n;
      const gasLimit = padded > MAX_ANCHOR_GAS ? MAX_ANCHOR_GAS : padded;
      const f = await feesOf(c, first);
      // a send whose maxFeePerGas would be above the cap is not made (ADR-023 §5.3 item 6): the
      // fee is never clamped, since a clamped send can sit under the base fee and hold the nonce
      if (f.maxFee > c.maxFeePerGas) throw new AnchorRpcError("eth_feeHistory", "above_fee_cap");
      const fields = { network: c.chain, nonce, maxPriorityFeePerGas: f.tip, maxFeePerGas: f.maxFee, gasLimit, data }; // prettier-ignore
      const s = await c.signer.sign(fields);
      // the send path's own guard, before the attempt is recorded (ADR-023a §3): bytes it would
      // refuse at send would leave an attempt that can never go out
      // the hash is this process's own Keccak of the bytes, never the signer's word; and the bytes
      // are exactly these fields, signed: the unsigned part is ours byte for byte, whatever signer
      if (
        s.from !== address ||
        baseAnchorWithSignatureOf(fields, address, s.raw)?.raw !== s.raw ||
        !isBaseAnchorTransaction(s.raw, c.chain, address) ||
        s.hash !== baseTransactionHash(s.raw)
      )
        // prettier-ignore
        throw new AnchorSignerError("signer_mismatch");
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
      /** A person's cancel: this hash on the attempt's nonce, to the sender itself, value 0, no
       * data (F14-5, ADR-023 §6.1). */
      readonly cancel: boolean;
    };

const seenOn = async (
  c: BaseAnchorConfig,
  s: ChainSource,
  address: string,
  txId: string,
  data: string,
  nonce: bigint | null,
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
    const cancel =
      nonce !== null &&
      quantity(tx.nonce) === nonce &&
      tx.hash === txId &&
      tx.blockHash === blockHash &&
      tx.from === address &&
      tx.to === address &&
      quantity(tx.value) === 0n &&
      tx.input === "0x";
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
      cancel,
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
        seenOn(c, first, from, attempt.txId, data, attempt.nonce),
        seenOn(c, second, from, attempt.txId, data, attempt.nonce),
      ]);
      if (a.kind === "seen" && b.kind === "seen") {
        const same =
          a.block === b.block && a.blockHash === b.blockHash && a.ok === b.ok && a.fee === b.fee;
        // F14-5, ADR-023 §6.1: a person's cancel of this wallet, final on both sources, used
        // the nonce, so no attempt on it can land: the check records `nonce_consumed`.
        if (same && a.cancel && b.cancel && from === address)
          return a.final && b.final ? { outcome: "nonce_used" } : { outcome: "not_found" };
        // An attempt of another address (one open across a key rotation, ADR-023 §5.4) is never
        // this wallet's anchor: it stays open for a person's `record_anchor_manual`.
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
      // seen on neither: the nonce at finalized above the attempt's on both means it can never
      // land. The nonce is read first and the transaction looked up again after it, by receipt and
      // by hash, so a backend that lags or prunes its index cannot make a landed attempt "used".
      try {
        const params = [from, "finalized"];
        const [na, nb] = await Promise.all([
          quantityOf(c.send, first, "eth_getTransactionCount", params),
          quantityOf(c.send, second, "eth_getTransactionCount", params),
        ]);
        if (na <= attempt.nonce || nb <= attempt.nonce) return { outcome: "not_found" };
        const gone = async (s: ChainSource) =>
          (await result(c.read, s, "eth_getTransactionReceipt", [attempt.txId])) === null &&
          (await result(c.read, s, "eth_getTransactionByHash", [attempt.txId])) === null;
        const [ga, gb] = await Promise.all([gone(first), gone(second)]);
        return ga && gb ? { outcome: "nonce_used" } : { outcome: "not_found" };
      } catch (e) {
        if (e instanceof AnchorRpcError) return { outcome: "not_found" };
        throw e;
      }
    },
  });
};

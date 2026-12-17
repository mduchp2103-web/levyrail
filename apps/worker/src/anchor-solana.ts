// The Solana side of anchoring (ADR-023 §5.1–§5.3): the sender over the `anchor_send` port and the
// reader over `chain_read`, for mainnet-beta or devnet. Amounts are `bigint` lamports (rule 1); a
// JSON number is taken only when it is a safe integer, as the transport's `JSON.parse` rounds above
// 2^53. The sender sends once, to the network's first source, with preflight on and no resend by
// the node; any answer but the node's acceptance throws (rule 5). The reader decides `included`
// only when both sources show the signature finalized, in the same slot, with the record's own
// memo from the anchor key; `expired` only when both sources' finalized height is past the
// attempt's last valid one and neither knows the signature (§5.3 item 4). No URL reaches an error.
import {
  type ChainSource,
  MAX_ANCHOR_COMPUTE_UNITS,
  MAX_ANCHOR_UNIT_PRICE,
  MEMO_PROGRAM,
  signSolanaAnchor,
  solanaAnchorAddress,
} from "@levyrail/connectors-verified/chain";
import type { AnchorEvidence, AnchorOpenAttempt } from "@levyrail/db";
import { AnchorRpcError } from "./anchor-base.js";
import type { AnchorChainReader, AnchorRead } from "./anchor-check-job.js";
import type {
  AnchorChainSender,
  AnchorRecordFields,
  SignedAnchorAttempt,
} from "./anchor-send-job.js";
import type { ChainRpcPort } from "./chain-rpc.js";

/** The Solana networks anchoring may use (ADR-023 §5.1). */
export const ANCHOR_SOLANA_NETWORKS: readonly string[] = Object.freeze([
  "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
]);
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

export interface SolanaAnchorConfig {
  readonly chain: string;
  /** The 32-byte ed25519 seed (`LEVYRAIL_ANCHOR_KEY_SOLANA`). */
  readonly seed: Uint8Array;
  /** `LEVYRAIL_ANCHOR_MIN_BALANCE_SOLANA`, lamports. */
  readonly minBalance: bigint;
  /** `LEVYRAIL_ANCHOR_CU_LIMIT_SOLANA`, 1 to MAX_ANCHOR_COMPUTE_UNITS. */
  readonly computeUnitLimit: bigint;
  /** `LEVYRAIL_ANCHOR_CU_PRICE_SOLANA`, micro-lamports per unit, 1 to MAX_ANCHOR_UNIT_PRICE. */
  readonly computeUnitPrice: bigint;
  /** The network's configured sources, `_1` first (ADR-019 §2.6). */
  readonly sources: readonly ChainSource[];
  /** `anchorSendPort(address, sources[0])`. */
  readonly send: ChainRpcPort;
  /** `chainReadPort()`. */
  readonly read: ChainRpcPort;
  readonly now?: () => Date;
}

const FINALIZED = Object.freeze({ commitment: "finalized" });
const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const safe = (x: unknown): bigint | null =>
  Number.isSafeInteger(x) && (x as number) >= 0 ? BigInt(x as number) : null;

/** The memo of §5.1: `LRA1:<YYYYMMDD>:<tree size>:<root, 64 lower-case hex>`. */
export const solanaRecordMemo = (r: AnchorRecordFields): string => {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(r.period)) throw new TypeError("period is YYYY-MM-DD");
  if (!(r.root instanceof Uint8Array) || r.root.length !== 32) throw new TypeError("root is 32 bytes"); // prettier-ignore
  if (!Number.isInteger(r.treeSize) || r.treeSize < 1) throw new TypeError("tree size is positive"); // prettier-ignore
  return `LRA1:${r.period.replaceAll("-", "")}:${String(r.treeSize)}:${Buffer.from(r.root).toString("hex")}`; // prettier-ignore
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
/** A `{ context, value }` answer's value. */
const valueOf = (x: unknown, method: string): unknown => {
  if (!isRecord(x) || !Object.hasOwn(x, "value")) throw new AnchorRpcError(method, "unusable");
  return x.value;
};

const checked = (c: SolanaAnchorConfig) => {
  if (!ANCHOR_SOLANA_NETWORKS.includes(c.chain)) throw new TypeError("not an anchoring Solana network"); // prettier-ignore
  if (
    c.sources.length !== 2 ||
    c.sources.some((s) => s.network !== c.chain || s.family !== "solana")
  )
    throw new TypeError("Solana anchoring needs the network's two sources");
  if (c.minBalance < 0n) throw new TypeError("minBalance out of range");
  if (c.computeUnitLimit < 1n || c.computeUnitLimit > MAX_ANCHOR_COMPUTE_UNITS)
    throw new TypeError("compute-unit limit out of range");
  if (c.computeUnitPrice < 1n || c.computeUnitPrice > MAX_ANCHOR_UNIT_PRICE)
    throw new TypeError("compute-unit price out of range");
  const [first, second] = c.sources as [ChainSource, ChainSource];
  return { first, second, address: solanaAnchorAddress(c.seed) };
};

export const solanaAnchorSender = (c: SolanaAnchorConfig): AnchorChainSender => {
  const { first, address } = checked(c);
  return Object.freeze({
    chain: c.chain,
    family: "solana" as const,
    address,
    minBalance: c.minBalance,
    async balance() {
      const v = safe(valueOf(await result(c.send, first, "getBalance", [address, FINALIZED]), "getBalance")); // prettier-ignore
      if (v === null) throw new AnchorRpcError("getBalance", "unusable");
      return v;
    },
    // the fee is fixed by the configured limit and price, each bounded at start-up (item 6)
    feeWithinCap: () => Promise.resolve(true),
    finalizedNonce: () => Promise.resolve(null),
    async sign(record: AnchorRecordFields, nonce: bigint | null): Promise<SignedAnchorAttempt> {
      if (nonce !== null) throw new TypeError("a Solana attempt has no nonce");
      const memo = solanaRecordMemo(record);
      const v = valueOf(await result(c.send, first, "getLatestBlockhash", [FINALIZED]), "getLatestBlockhash"); // prettier-ignore
      const height = isRecord(v) ? safe(v.lastValidBlockHeight) : null;
      if (!isRecord(v) || typeof v.blockhash !== "string" || height === null)
        throw new AnchorRpcError("getLatestBlockhash", "unusable");
      const s = signSolanaAnchor(
        { blockhash: v.blockhash, memo, computeUnitLimit: c.computeUnitLimit, computeUnitPrice: c.computeUnitPrice }, // prettier-ignore
        c.seed,
      );
      return {
        rawTx: Uint8Array.from(Buffer.from(s.transaction, "base64")),
        txId: s.signature,
        recentBlockhash: v.blockhash,
        lastValidBlockHeight: height,
      };
    },
    async send(signed: SignedAnchorAttempt): Promise<void> {
      const tx = Buffer.from(signed.rawTx).toString("base64");
      const sig = await result(c.send, first, "sendTransaction", [tx, { encoding: "base64", skipPreflight: false, maxRetries: 0 }]); // prettier-ignore
      if (sig !== signed.txId) throw new AnchorRpcError("sendTransaction", "unusable");
    },
  });
};

/** What one source shows of one signature. */
type Seen =
  | { readonly kind: "unusable" }
  | { readonly kind: "absent"; readonly height: bigint }
  | { readonly kind: "pending" }
  | {
      readonly kind: "final";
      readonly slot: bigint;
      readonly blockTime: number;
      readonly ok: boolean;
      readonly fee: bigint;
      readonly dataOk: boolean;
    };

/** The transaction's own memo from the anchor key, and nothing but compute-budget beside it. */
const memoOk = (tx: Record<string, unknown>, from: string, memo: string): boolean => {
  const t = tx.transaction;
  const message = isRecord(t) ? t.message : undefined;
  if (!isRecord(message) || !Array.isArray(message.accountKeys) || !Array.isArray(message.instructions)) return false; // prettier-ignore
  const payer: unknown = message.accountKeys[0];
  if (!isRecord(payer) || payer.pubkey !== from || payer.signer !== true) return false;
  if (message.accountKeys.filter((k) => isRecord(k) && k.signer === true).length !== 1)
    return false;
  const others = message.instructions.filter((i) => !(isRecord(i) && i.programId === COMPUTE_BUDGET)); // prettier-ignore
  const only: unknown = others[0];
  return others.length === 1 && isRecord(only) && only.programId === MEMO_PROGRAM && only.parsed === memo; // prettier-ignore
};

const seenOn = async (
  c: SolanaAnchorConfig,
  s: ChainSource,
  attempt: AnchorOpenAttempt,
  memo: string,
): Promise<Seen> => {
  try {
    const statuses = valueOf(
      await result(c.read, s, "getSignatureStatuses", [[attempt.txId], { searchTransactionHistory: true }]), // prettier-ignore
      "getSignatureStatuses",
    );
    if (!Array.isArray(statuses) || statuses.length !== 1) return { kind: "unusable" };
    const status: unknown = statuses[0];
    if (status === null) {
      const height = safe(await result(c.read, s, "getBlockHeight", [FINALIZED]));
      return height === null ? { kind: "unusable" } : { kind: "absent", height };
    }
    if (!isRecord(status)) return { kind: "unusable" };
    if (status.confirmationStatus !== "finalized") return { kind: "pending" };
    const tx = await result(c.read, s, "getTransaction", [attempt.txId, { commitment: "finalized", encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }]); // prettier-ignore
    if (tx === null) return { kind: "pending" };
    if (!isRecord(tx) || !isRecord(tx.meta)) return { kind: "unusable" };
    const slot = safe(tx.slot);
    const fee = safe(tx.meta.fee);
    const time = tx.blockTime;
    if (slot === null || fee === null || !Number.isSafeInteger(time) || (time as number) <= 0 || (time as number) > 253_402_300_799) return { kind: "unusable" }; // prettier-ignore
    return {
      kind: "final",
      slot,
      blockTime: time as number,
      ok: tx.meta.err === null,
      fee,
      dataOk: memoOk(tx, attempt.fromAddress, memo) && safe(status.slot) === slot,
    };
  } catch (e) {
    if (e instanceof AnchorRpcError) return { kind: "unusable" };
    throw e;
  }
};

export const solanaAnchorReader = (c: SolanaAnchorConfig): AnchorChainReader => {
  const { first, second, address } = checked(c);
  const now = c.now ?? (() => new Date());
  return Object.freeze({
    chain: c.chain,
    family: "solana" as const,
    async read(attempt: AnchorOpenAttempt, record: AnchorRecordFields): Promise<AnchorRead> {
      const memo = solanaRecordMemo(record);
      const [a, b] = await Promise.all([
        seenOn(c, first, attempt, memo),
        seenOn(c, second, attempt, memo),
      ]);
      const sources = [first.label, second.label];
      if (a.kind === "final" && b.kind === "final") {
        const same = a.slot === b.slot && a.ok === b.ok && a.fee === b.fee && a.blockTime === b.blockTime; // prettier-ignore
        if (!same || !a.dataOk || !b.dataOk || attempt.fromAddress !== address) return { outcome: "sources_disagree" }; // prettier-ignore
        const evidence: AnchorEvidence = {
          block: Number(a.slot),
          block_time: new Date(a.blockTime * 1000).toISOString(),
          read_at: now().toISOString(),
          sources,
        };
        return { outcome: "included", failed: !a.ok, evidence, feePaid: a.fee };
      }
      const known = (x: Seen) => x.kind === "final" || x.kind === "pending";
      if ((known(a) && b.kind === "absent") || (a.kind === "absent" && known(b)))
        return { outcome: "sources_disagree" };
      if (a.kind === "absent" && b.kind === "absent" && attempt.lastValidBlockHeight !== null) {
        const last = attempt.lastValidBlockHeight;
        if (a.height > last && b.height > last) {
          const height = a.height < b.height ? a.height : b.height;
          if (height > BigInt(Number.MAX_SAFE_INTEGER)) return { outcome: "not_found" };
          return {
            outcome: "expired",
            evidence: { finalized_block_height: Number(height), signature_found: false, sources },
          };
        }
      }
      return { outcome: "not_found" };
    },
  });
};

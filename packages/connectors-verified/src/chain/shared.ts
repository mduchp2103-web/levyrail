// The chain-neutral part of the on-chain check `chain_payment` (ADR-019, ADR-019a §2 and §3a; spec
// §4.14a): the reading each chain file produces, the one judge that turns two sources' readings into
// a result, the nonce and its two encodings, and the transaction-id form per network. A chain file
// never decides `pass`; this file does, once, for both families. Pure: no network, no clock.
import { jcs, jcsSha256 } from "@levyrail/contracts";
import {
  CHAIN_PAYMENT_REASONS,
  type ChainPaymentEvidence,
  chainAddressFits,
} from "@levyrail/contracts/api";

export type ChainReason = (typeof CHAIN_PAYMENT_REASONS)[number];
export type ChainFailed = "payee" | "amount" | "failed_transaction";
export type ChainFamily = "evm" | "solana";

/** The schema version of `ChainReading`; the evidence stores it beside each reading's digest. */
export const CHAIN_READING_VERSION = 1;

/** Where a transfer sits: the log index on Base, the instruction index on Solana. */
export type ChainPosition =
  | { readonly family: "evm"; readonly log_index: number }
  | { readonly family: "solana"; readonly outer: number; readonly inner: number | null };

/**
 * One transfer of the approved asset whose source or destination is the payer's or the payee's
 * account (ADR-019a §3a.2). `from` and `to` are those accounts as the chain names them: the wallet
 * and `pay_to` on Base; ATA(w), ATA(p) or another token account on Solana, whose owner the chain
 * file has already cross-checked. `amount` is the raw integer string (never a number, rule 1).
 */
export interface ChainTransfer {
  readonly from: string;
  readonly to: string;
  /** The owners of `from` and `to` (on Base the same addresses), as the chain file read them. */
  readonly from_owner: string;
  readonly to_owner: string;
  readonly amount: string;
  /** Bound to this action (ADR-019a §3a.4): Base by its `AuthorizationUsed`, Solana by the memo. */
  readonly bound: boolean;
  readonly position: ChainPosition;
}

/**
 * Facts of the transaction that a chain file found and that end the check whatever else holds
 * (each is a terminal reason; ADR-019a §3.2, §3.3, §3a.1, §3a.3).
 */
export type ChainFact =
  | "unsupported_transaction_version"
  | "unsupported_transaction"
  | "unsupported_signer"
  | "unsupported_destination";

/**
 * What one source says about the transaction, normalised so that two sources can be compared
 * whole (ADR-019a §2, §3a.6). JSON only (strings, booleans, integers), so its digest is stable.
 */
export interface ChainReading {
  readonly version: number;
  readonly family: ChainFamily;
  /** The payer's and the payee's account in the chain's terms (Solana: ATA(w), ATA(p)). */
  readonly payer_account: string;
  readonly payee_account: string;
  /** `false` when the transaction failed (`status` 0, `meta.err` set). */
  readonly succeeded: boolean;
  readonly final: boolean;
  /** Block number or slot (decimal string), its hash, and its time in whole seconds. */
  readonly block: { readonly number: string; readonly hash: string; readonly time: number };
  /** Of a failed transaction only: whether its binding is visible and binds (§3a.5). */
  readonly failed_binds: boolean;
  readonly transfers: readonly ChainTransfer[];
  readonly facts: readonly ChainFact[];
}

/** One source's answer: a reading, or why there is none. */
export type SourceAnswer =
  | { readonly label: string; readonly kind: "reading"; readonly reading: ChainReading }
  | {
      readonly label: string;
      readonly kind: "not_found" | "unreachable" | "unusable";
    };

/** What was approved (ADR-019 §2.1): the check compares with this, never with the report. */
export interface Approved {
  readonly network: string;
  readonly wallet: string;
  readonly pay_to: string;
  readonly asset: string;
  /** Atomic units, a canonical integer string. */
  readonly amount: string;
  /** `0x` and 64 lower-case hex. */
  readonly nonce: string;
  /** When the nonce was drawn (`payment_nonce_at`), in milliseconds since the epoch. */
  readonly nonce_at_ms: number;
}

export interface JudgeInput {
  readonly approved: Approved;
  /** The transaction id as reported. */
  readonly transaction: string;
  /** The operator's switch allows this network (test networks: always). */
  readonly network_enabled: boolean;
  /** Solana's binding is not yet proven on a real network (ADR-019a §3a.4). */
  readonly solana_fallback: boolean;
  /** The answers of the configured, usable sources (two are needed). */
  readonly answers: readonly SourceAnswer[];
}

export interface Judgement {
  readonly result: "pass" | "fail" | "unknown";
  readonly reason: ChainReason | null;
  readonly failed: readonly ChainFailed[];
  /** The transfer a pass or a fail rests on. */
  readonly transfer: ChainTransfer | null;
}

const HEX64 = /^0x[0-9a-f]{64}$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
/** The 60-second allowance of ADR-019 §2.4. */
export const CLOCK_ALLOWANCE_MS = 60_000;

export const familyOf = (network: string): ChainFamily | null =>
  network.startsWith("eip155:") ? "evm" : network.startsWith("solana:") ? "solana" : null;

/** The nonce as the EIP-3009 `nonce` (the same 32 bytes) and as the Solana memo (ADR-019a §3.4). */
export const nonceEncodings = (nonce: string): { eip3009: string; memo: string } => {
  if (!HEX64.test(nonce)) throw new Error("a nonce is 0x and 64 lower-case hex");
  return { eip3009: nonce, memo: nonce.slice(2) };
};

const base58Length = (s: string): number | null => {
  if (!BASE58.test(s)) return null;
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(ALPHABET.indexOf(c));
  let bytes = 0;
  for (let m = n; m > 0n; m >>= 8n) bytes++;
  for (const c of s) {
    if (c !== "1") break;
    bytes++;
  }
  return bytes;
};

/**
 * The transaction id in the form of its network, or `null` (ADR-019a §3.1): Base `0x` and 64 hex,
 * lower-cased (§3a.8); Solana a base58 signature of exactly 64 bytes. Anything else ends as
 * `not_found` at once, without a read.
 */
export const transactionIdOf = (network: string, id: string): string | null => {
  const family = familyOf(network);
  if (family === "evm") return /^0x[0-9a-fA-F]{64}$/.test(id) ? id.toLowerCase() : null;
  if (family === "solana") return base58Length(id) === 64 ? id : null;
  return null;
};

const big = (s: string): bigint => BigInt(s);

/**
 * Judge one bound reading that both sources agree on, from step 10 down (ADR-019a §3a.2, §3a.5).
 * The caller has already ended the source, agreement and existence steps.
 */
const judgeReading = (r: ChainReading, a: Approved, fallback: boolean): Judgement => {
  const none = (reason: ChainReason): Judgement => ({
    result: "unknown",
    reason,
    failed: [],
    transfer: null,
  });
  if (r.facts.includes("unsupported_transaction_version"))
    return none("unsupported_transaction_version");
  if (r.facts.includes("unsupported_transaction")) return none("unsupported_transaction");
  if (!r.final) return none("pending_finality");
  if (r.block.time * 1000 < a.nonce_at_ms - CLOCK_ALLOWANCE_MS) return none("clock_anomaly");
  // Beyond this point a result rests on the binding; Solana's is not yet proven (step 14).
  const held = (j: Judgement): Judgement =>
    fallback && r.family === "solana" ? none("binding_unconfirmed") : j;
  if (!r.succeeded) {
    // A failed transaction is judged on its binding only; a reverted Base one never binds.
    if (!r.failed_binds || r.family === "evm") return none("unbound_transfer");
    return held({ result: "fail", reason: null, failed: ["failed_transaction"], transfer: null });
  }
  const bound = r.transfers.filter((t) => t.bound);
  if (bound.length === 0) return none("unbound_transfer");
  if (r.facts.includes("unsupported_signer")) return none("unsupported_signer");
  if (r.facts.includes("unsupported_destination")) return none("unsupported_destination");
  const toPayee = bound.filter((t) => t.to === r.payee_account);
  // The payee paid by another route, with no bound transfer to it: a fact, never a fail.
  const elsewhere = r.transfers.some((t) => t.to === r.payee_account && t.from !== r.payer_account);
  if (toPayee.length === 0 && elsewhere) return none("unsupported_transaction");
  const otherLegs = r.transfers.some(
    (t) => !t.bound && t.from === r.payer_account && t.to !== r.payee_account,
  );
  if (r.transfers.some((t) => t.from === r.payee_account))
    return held(none("refund_in_transaction"));
  if ((toPayee.length > 0 && toPayee.length < bound.length) || (toPayee.length > 0 && otherLegs))
    return held(none("split_payment"));
  if (toPayee.length > 1) return held(none("multiple_matches"));
  const t = toPayee[0] ?? bound[0];
  if (t === undefined) return none("unbound_transfer");
  if (toPayee.length === 0) {
    // Paid elsewhere: the evidence shows the first bound transfer, and names each field that
    // differs from the approval.
    const failed: ChainFailed[] = big(t.amount) !== big(a.amount) ? ["payee", "amount"] : ["payee"];
    return held({ result: "fail", reason: null, failed, transfer: t });
  }
  if (big(t.amount) !== big(a.amount))
    return held({ result: "fail", reason: null, failed: ["amount"], transfer: t });
  return held({ result: "pass", reason: null, failed: [], transfer: t });
};

/**
 * The result of `chain_payment` for two sources' answers, in the order of ADR-019a §3a.5. The
 * endings over time (`not_found` after one hour, `finality_timeout`, `recheck_limit`) are the
 * re-check job's, outside this function.
 */
export const judge = (input: JudgeInput): Judgement => {
  const none = (reason: ChainReason): Judgement => ({
    result: "unknown",
    reason,
    failed: [],
    transfer: null,
  });
  const family = familyOf(input.approved.network);
  if (!input.network_enabled) return none("network_disabled");
  if (family === null || input.answers.length < 2) return none("no_sources");
  if (transactionIdOf(input.approved.network, input.transaction) === null) return none("not_found");
  const [x, y] = input.answers;
  if (x === undefined || y === undefined || x.label === y.label) return none("no_sources");
  if (x.kind === "unreachable" || y.kind === "unreachable") return none("source_unreachable");
  if (x.kind === "unusable" || y.kind === "unusable") return none("source_unusable");
  if (x.kind === "reading" && y.kind === "reading") {
    for (const r of [x.reading, y.reading])
      if (r.version !== CHAIN_READING_VERSION || r.family !== family)
        return none("source_unusable");
    if (jcs(x.reading) !== jcs(y.reading)) return none("sources_disagree");
    return judgeReading(x.reading, input.approved, input.solana_fallback);
  }
  // One finds it and the other does not: never `not_found`, never a pass on one source.
  if (x.kind !== y.kind) return none("sources_disagree");
  return none("not_found");
};

/** The SHA-256 of a reading's canonical JSON (ADR-019a §3a.6). */
export const readingDigest = (r: ChainReading): string => jcsSha256(r);

/**
 * The private evidence of a judgement (spec §4.14a): what the agreed reading showed, the sources by
 * label, version and digest, never a URL or a key. `builder_codes` is Base's information read,
 * added by the chain file; `null` here.
 */
export const evidenceOf = (
  input: JudgeInput,
  j: Judgement,
  fetchedAt: string,
): ChainPaymentEvidence => {
  const a = input.approved;
  const first = input.answers[0];
  const reading = first?.kind === "reading" ? first.reading : null;
  const t = j.transfer;
  const tx = transactionIdOf(a.network, input.transaction) ?? input.transaction;
  const fits = (s: string | null) => (s !== null && chainAddressFits(a.network, s) ? s : null);
  return {
    network: a.network,
    transaction: tx,
    block: reading === null ? null : { number: reading.block.number, hash: reading.block.hash },
    chain_specific:
      t === null
        ? null
        : t.position.family === "evm"
          ? { family: "evm", log_index: t.position.log_index, builder_codes: null }
          : { family: "solana", outer: t.position.outer, inner: t.position.inner },
    // (Solana's transfer names token accounts; the evidence names their owners)
    payer: t === null ? null : fits(t.from_owner),
    payee: t === null ? null : fits(t.to_owner),
    asset: t === null ? null : a.asset,
    amount: t === null ? null : t.amount,
    nonce: a.nonce,
    // a failed transaction that binds matched the nonce without a transfer (§3a.5)
    nonce_matched: t !== null ? t.bound : reading?.failed_binds === true ? true : null,
    final: reading?.final ?? null,
    sources: input.answers.slice(0, 2).map((s) => ({
      label: s.label,
      reading_version: s.kind === "reading" ? s.reading.version : null,
      reading_sha256: s.kind === "reading" ? readingDigest(s.reading) : null,
    })),
    reason: j.reason,
    failed: [...j.failed],
    fetched_at: fetchedAt,
  };
};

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
/** The one order a chain file emits its facts in, so that two equal readings compare equal. */
export const CHAIN_FACTS: readonly ChainFact[] = [
  "unsupported_transaction_version",
  "unsupported_transaction",
  "unsupported_signer",
  "unsupported_destination",
];

/**
 * What one source says about the transaction, normalised so that two sources can be compared
 * whole (ADR-019a §2, §3a.6). JSON only (strings, booleans, integers), so its digest is stable.
 */
export interface ChainReading {
  readonly version: number;
  readonly family: ChainFamily;
  /**
   * The chain identity as the source reported it, in CAIP-2 form (`eip155:` and the decimal of
   * `eth_chainId`; `solana:` and the first 32 characters of the genesis hash), and the asset whose
   * transfers are listed (the token contract or the mint). Both must equal the approval.
   */
  readonly network: string;
  readonly asset: string;
  /** The payer's and the payee's account in the chain's terms (Solana: ATA(w), ATA(p)). */
  readonly payer_account: string;
  readonly payee_account: string;
  /** `false` when the transaction failed (`status` 0, `meta.err` set). */
  readonly succeeded: boolean;
  readonly final: boolean;
  /** Block number or slot (decimal string), its hash, and its time in whole seconds (Unix). */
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
  // 64 bytes take 64 to 88 characters; a longer string is refused before any arithmetic.
  if (s.length < 64 || s.length > 88 || !BASE58.test(s)) return null;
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

/** A canonical unsigned integer string, as the contract's `AtomicAmount` (rule 1). */
const AMOUNT = /^(0|[1-9][0-9]{0,77})$/;
const big = (s: string): bigint => BigInt(s);
/** The latest block time taken as seconds: later than year 5138 means the unit is wrong. */
const MAX_BLOCK_SECONDS = 1e11;

/** With the `u` flag a paired surrogate is one code point; only a lone one matches. */
const LONE_SURROGATE = /\p{Cs}/u;
const isIndex = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) >= 0;
const isText = (s: unknown): s is string => typeof s === "string" && !LONE_SURROGATE.test(s);

/**
 * The reading has the shape `ChainReading` promises, so that comparing and judging it cannot
 * throw (a malformed reading is `source_unusable`, never a verdict). Amounts are only checked to
 * be strings here: a non-canonical amount is the transaction's fact (step 8), not the source's.
 */
const wellFormed = (reading: ChainReading): boolean => {
  // A source's reading is untrusted data: checked field by field as `unknown`.
  type Loose = Record<string, unknown>;
  const obj = (x: unknown): Loose | null =>
    typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Loose) : null;
  const r = obj(reading);
  if (r === null) return false;
  const positionOk = (x: unknown): boolean => {
    const p = obj(x);
    if (p === null || p.family !== r.family) return false;
    return p.family === "evm"
      ? isIndex(p.log_index)
      : isIndex(p.outer) && (p.inner === null || isIndex(p.inner));
  };
  const transferOk = (x: unknown): boolean => {
    const t = obj(x);
    return (
      t !== null &&
      [t.from, t.to, t.from_owner, t.to_owner, t.amount].every(isText) &&
      typeof t.bound === "boolean" &&
      positionOk(t.position)
    );
  };
  const factRank = (f: unknown): number => CHAIN_FACTS.indexOf(f as ChainFact);
  const block = obj(r.block);
  const { transfers, facts } = r;
  return (
    [r.network, r.asset, r.payer_account, r.payee_account].every(isText) &&
    [r.succeeded, r.final, r.failed_binds].every((b) => typeof b === "boolean") &&
    block !== null &&
    isText(block.number) &&
    isText(block.hash) &&
    Number.isSafeInteger(block.time) &&
    (block.time as number) > 0 &&
    (block.time as number) < MAX_BLOCK_SECONDS &&
    Array.isArray(transfers) &&
    transfers.every(transferOk) &&
    Array.isArray(facts) &&
    // each fact known, once, in the order of CHAIN_FACTS
    facts.every((f, i) => factRank(f) >= 0 && (i === 0 || factRank(f) > factRank(facts[i - 1])))
  );
};

/**
 * The reading is of the approved chain and asset, and its accounts are the approved ones: on Base
 * the payer's and the payee's account are the wallet and `pay_to`; on both chains a transfer from
 * the payer's account is owned by the wallet and one into the payee's account by `pay_to`. A
 * reading that breaks this is the source's error (`source_unusable`), never a verdict.
 */
const ofTheApproval = (r: ChainReading, a: Approved): boolean =>
  r.network === a.network &&
  r.asset === a.asset &&
  (r.family !== "evm" || (r.payer_account === a.wallet && r.payee_account === a.pay_to)) &&
  r.transfers.every(
    (t) =>
      (t.from !== r.payer_account || t.from_owner === a.wallet) &&
      (t.to !== r.payee_account || t.to_owner === a.pay_to) &&
      (t.from !== r.payee_account || t.from_owner === a.pay_to) &&
      (t.to !== r.payer_account || t.to_owner === a.wallet),
  );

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
  // An amount that is not a canonical integer cannot be judged (§3a.1); nothing passes on zero.
  if (
    !AMOUNT.test(a.amount) ||
    a.amount === "0" ||
    !r.transfers.every((t) => AMOUNT.test(t.amount))
  )
    return none("unsupported_transaction");
  const bound = r.transfers.filter((t) => t.bound);
  const toPayee = bound.filter((t) => t.to === r.payee_account);
  if (r.succeeded) {
    // Paid from elsewhere (§3a.2, step 8): a bound transfer not from the payer's account, or the
    // payee paid by another route with no bound transfer to it. A fact, never a fail.
    const elsewhere = r.transfers.some(
      (t) => t.to === r.payee_account && t.from !== r.payer_account,
    );
    if (bound.some((t) => t.from !== r.payer_account) || (toPayee.length === 0 && elsewhere))
      return none("unsupported_transaction");
  }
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
  const first = bound[0];
  if (first === undefined) return none("unbound_transfer");
  if (r.facts.includes("unsupported_signer")) return none("unsupported_signer");
  if (r.facts.includes("unsupported_destination")) return none("unsupported_destination");
  // Another account of the payee than the one the chain names is a destination the check does not
  // follow (§3a.3), whatever the chain file found.
  if (bound.some((t) => t.to !== r.payee_account && t.to_owner === a.pay_to))
    return none("unsupported_destination");
  // Other legs (§3a.2): on Base an unbound transfer from the wallet next to a bound one; on Solana
  // a bound transaction has none, and one listed anyway is treated the same.
  const otherLegs = r.transfers.some((t) => !t.bound && t.from === r.payer_account);
  if (r.transfers.some((t) => t.from === r.payee_account))
    return held(none("refund_in_transaction"));
  if ((toPayee.length > 0 && toPayee.length < bound.length) || otherLegs)
    return held(none("split_payment"));
  if (toPayee.length > 1) return held(none("multiple_matches"));
  const t = toPayee[0];
  if (t === undefined) {
    // Paid elsewhere: the evidence shows the first bound transfer, and names each field that
    // differs from the approval.
    const failed: ChainFailed[] =
      big(first.amount) !== big(a.amount) ? ["payee", "amount"] : ["payee"];
    return held({ result: "fail", reason: null, failed, transfer: first });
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
  const [x, y] = input.answers;
  if (family === null || x === undefined || y === undefined || x.label === y.label)
    return none("no_sources");
  // A malformed id ends at once, without a read (§3.1), so it wins over the sources' state.
  if (transactionIdOf(input.approved.network, input.transaction) === null) return none("not_found");
  if (x.kind === "unreachable" || y.kind === "unreachable") return none("source_unreachable");
  if (x.kind === "unusable" || y.kind === "unusable") return none("source_unusable");
  if (x.kind === "reading" && y.kind === "reading") {
    for (const r of [x.reading, y.reading])
      if (r.version !== CHAIN_READING_VERSION || r.family !== family || !wellFormed(r))
        return none("source_unusable");
    if (jcs(x.reading) !== jcs(y.reading)) return none("sources_disagree");
    if (!ofTheApproval(x.reading, input.approved)) return none("source_unusable");
    try {
      return judgeReading(x.reading, input.approved, input.solana_fallback);
    } catch {
      // Never a verdict from a reading the judge could not handle.
      return none("source_unusable");
    }
  }
  // One finds it and the other does not: never `not_found`, never a pass on one source.
  if (x.kind !== y.kind) return none("sources_disagree");
  return none("not_found");
};

const agreed = (p: ChainReading, q: ChainReading): boolean => {
  try {
    return wellFormed(p) && wellFormed(q) && jcs(p) === jcs(q);
  } catch {
    return false;
  }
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
  // Only a reading both sources agree on is shown; a disagreement shows none.
  const [x, y] = input.answers;
  const reading =
    x?.kind === "reading" && y?.kind === "reading" && agreed(x.reading, y.reading)
      ? x.reading
      : null;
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
    asset: t === null || reading === null ? null : fits(reading.asset),
    amount: t === null ? null : t.amount,
    nonce: a.nonce,
    // a failed transaction that binds matched the nonce without a transfer (§3a.5)
    nonce_matched: t !== null ? t.bound : reading?.failed_binds === true ? true : null,
    final: reading?.final ?? null,
    sources: input.answers.slice(0, 2).map((s) => ({
      label: s.label,
      // a malformed reading has no digest (it cannot be put in canonical form)
      reading_version: s.kind === "reading" && wellFormed(s.reading) ? s.reading.version : null,
      reading_sha256:
        s.kind === "reading" && wellFormed(s.reading) ? readingDigest(s.reading) : null,
    })),
    reason: j.reason,
    failed: [...j.failed],
    fetched_at: fetchedAt,
  };
};

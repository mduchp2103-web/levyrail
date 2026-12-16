// The chain-neutral part of the on-chain check `chain_payment` (ADR-019, ADR-019a §2 and §3a; spec
// §4.14a): the reading each chain file produces, the one judge that turns two sources' readings into
// a result, the nonce and its two encodings, and the transaction-id form per network. A chain file
// never decides `pass`; this file does, once, for both families. Pure: no network, no clock (the
// asset registry of `@levyrail/assets` is a file shipped with the code).
import { findByChainAndAddress } from "@levyrail/assets";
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
  /**
   * The transaction this reading is of, in the form of `transactionIdOf`: it must equal the
   * reported id, and it ties the stored digest to the transaction for the re-judge (§3a.4).
   */
  readonly transaction: string;
  /** The payer's and the payee's account in the chain's terms (Solana: ATA(w), ATA(p)). */
  readonly payer_account: string;
  readonly payee_account: string;
  /** `false` when the transaction failed (`status` 0, `meta.err` set). */
  readonly succeeded: boolean;
  readonly final: boolean;
  /**
   * Block number or slot (decimal string), a hash, and the time in whole seconds (Unix). On Base the
   * hash is the block's; on Solana it is the transaction's `recentBlockhash`, compared between the
   * sources but shown in the evidence's `chain_specific`, never as the block's (ADR-019a §3a.6).
   */
  readonly block: { readonly number: string; readonly hash: string; readonly time: number };
  /** Of a failed transaction only: whether its binding is visible and binds (§3a.5). */
  readonly failed_binds: boolean;
  readonly transfers: readonly ChainTransfer[];
  readonly facts: readonly ChainFact[];
}

/**
 * One source's answer: a reading, or why there is none. `unsupported_version` is Solana's JSON-RPC
 * error -32015 to `getTransaction` (a version above the one asked for): the source finds the
 * transaction but will not show it. Only both sources answering it is a result (ADR-019a §3a.6).
 */
export type SourceAnswer =
  | { readonly label: string; readonly kind: "reading"; readonly reading: ChainReading }
  | {
      readonly label: string;
      readonly kind: "not_found" | "unreachable" | "unusable" | "unsupported_version";
    };

/**
 * The decimals of a Solana asset Levyrail lists, or `null` (ADR-019a §3a.1, C4 7753774526): USDC
 * only, by the asset registry's symbol and kind, which holds its address and decimals with their
 * source. A Solana approval of another asset ends `unsupported_transaction` until a listed entry
 * brings its decimals.
 */
export const solanaListedDecimals = (network: string, asset: string): number | null => {
  if (familyOf(network) !== "solana") return null;
  const found = findByChainAndAddress(network, asset);
  return found?.symbol === "USDC" && found.kind === "stablecoin" ? found.decimals : null;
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
  /**
   * The payer's and the payee's account derived from the approval by the chain file: the wallet and
   * `pay_to` on Base, ATA(w) and ATA(p) on Solana (§3a.3). A reading naming others is unusable.
   */
  readonly accounts: { readonly payer: string; readonly payee: string };
  /** The transaction id as reported; `null` when the succeeded report named none (§3a.9). */
  readonly transaction: string | null;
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
  /**
   * The check ends here (spec §4.14a, the "Terminal" column); `false` means the re-check job reads
   * again. `not_found` is terminal only for a malformed id or no transaction at all; from two
   * sources that find nothing it is re-checked, and the job ends it after one hour.
   */
  readonly terminal: boolean;
}

/** The reasons the re-check job reads again (spec §4.14a); every other ending is terminal. */
const RECHECKED: readonly ChainReason[] = [
  "source_unreachable",
  "source_unusable",
  "sources_disagree",
  "not_found",
  "pending_finality",
];
const unknownOf = (reason: ChainReason, terminal = !RECHECKED.includes(reason)): Judgement => ({
  result: "unknown",
  reason,
  failed: [],
  transfer: null,
  terminal,
});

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

/** The forms the contract's evidence takes (`BlockNumber`, `AsciiId`, the index bounds). */
const BLOCK_NUMBER = /^(0|[1-9][0-9]{0,19})$/;
const ASCII_ID = /^[\x21-\x7E]{1,255}$/;
const MAX_LOG_INDEX = 2 ** 31 - 1;
const MAX_INDEX = 65_535;
/** CAIP-2, as the contract's `Network`. */
const NETWORK = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;
const SOURCE_LABEL = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const EVM_ADDRESS = /^0x[0-9a-f]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const isIndex = (n: unknown, max: number): boolean =>
  Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= max;

type Loose = Record<string, unknown>;
/** A plain JSON object with exactly these keys, or `null`. */
const plain = (x: unknown, keys: readonly string[]): Loose | null => {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return null;
  const proto: unknown = Object.getPrototypeOf(x);
  if (proto !== Object.prototype && proto !== null) return null;
  const own = Object.keys(x);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(x, k)) ? (x as Loose) : null;
};
const plainArray = (x: unknown): x is unknown[] =>
  Array.isArray(x) && Object.getPrototypeOf(x) === Array.prototype;

/** `p` comes strictly before `q` in the transaction (both well-formed, of one family). */
const before = (p: unknown, q: unknown): boolean => {
  const a = p as ChainPosition;
  const b = q as ChainPosition;
  if (a.family === "evm" && b.family === "evm") return a.log_index < b.log_index;
  if (a.family !== "solana" || b.family !== "solana") return false;
  if (a.outer !== b.outer) return a.outer < b.outer;
  return a.inner === null ? b.inner !== null : b.inner !== null && a.inner < b.inner;
};

const READING_KEYS = [
  "version",
  "family",
  "network",
  "asset",
  "transaction",
  "payer_account",
  "payee_account",
  "succeeded",
  "final",
  "block",
  "failed_binds",
  "transfers",
  "facts",
];
const TRANSFER_KEYS = ["from", "to", "from_owner", "to_owner", "amount", "bound", "position"];

/**
 * The reading has exactly the shape `ChainReading` promises, in the forms the evidence takes, so
 * that comparing and judging it cannot throw and a verdict's evidence is always valid. A source's
 * reading is untrusted data, checked field by field; a malformed one is `source_unusable`, never a
 * verdict. Amounts are only checked to be strings: a non-canonical amount is the transaction's
 * fact (step 8), not the source's.
 */
const wellFormed = (reading: unknown): reading is ChainReading => {
  const r = plain(reading, READING_KEYS);
  if (r === null || r.version !== CHAIN_READING_VERSION) return false;
  const family = r.family;
  if (family !== "evm" && family !== "solana") return false;
  const address = (x: unknown): boolean =>
    typeof x === "string" && (family === "evm" ? EVM_ADDRESS : SOLANA_ADDRESS).test(x);
  const positionOk = (x: unknown): boolean => {
    if (family === "evm") {
      const p = plain(x, ["family", "log_index"]);
      return p?.family === "evm" && isIndex(p.log_index, MAX_LOG_INDEX);
    }
    const p = plain(x, ["family", "outer", "inner"]);
    return (
      p?.family === "solana" &&
      isIndex(p.outer, MAX_INDEX) &&
      (p.inner === null || isIndex(p.inner, MAX_INDEX))
    );
  };
  const transferOk = (x: unknown): boolean => {
    const t = plain(x, TRANSFER_KEYS);
    return (
      t !== null &&
      [t.from, t.to, t.from_owner, t.to_owner].every(address) &&
      // on Base an address is its own owner
      (family !== "evm" || (t.from_owner === t.from && t.to_owner === t.to)) &&
      typeof t.amount === "string" &&
      t.amount.length <= 100 &&
      typeof t.bound === "boolean" &&
      positionOk(t.position)
    );
  };
  const factRank = (f: unknown): number => CHAIN_FACTS.indexOf(f as ChainFact);
  const block = plain(r.block, ["number", "hash", "time"]);
  const { transfers, facts } = r;
  return (
    typeof r.network === "string" &&
    typeof r.transaction === "string" &&
    [r.asset, r.payer_account, r.payee_account].every(address) &&
    [r.succeeded, r.final, r.failed_binds].every((b) => typeof b === "boolean") &&
    block !== null &&
    typeof block.number === "string" &&
    BLOCK_NUMBER.test(block.number) &&
    typeof block.hash === "string" &&
    // Solana's is the recentBlockhash the evidence shows (§3a.6): base58 of 32 bytes
    (family === "evm" ? ASCII_ID : SOLANA_ADDRESS).test(block.hash) &&
    Number.isSafeInteger(block.time) &&
    (block.time as number) > 0 &&
    (block.time as number) < MAX_BLOCK_SECONDS &&
    plainArray(transfers) &&
    transfers.every(transferOk) &&
    // in the chain's order, each place once, so a fail's first bound transfer is the first by
    // position (spec §4.14a): Base by log index; Solana by outer, an outer before its inner ones
    transfers.every(
      (t, i) => i === 0 || before((transfers[i - 1] as Loose).position, (t as Loose).position),
    ) &&
    plainArray(facts) &&
    // each fact known, once, in the order of CHAIN_FACTS
    facts.every((f, i) => factRank(f) >= 0 && (i === 0 || factRank(f) > factRank(facts[i - 1])))
  );
};

/**
 * The reading is of the approved chain and asset and names the approved accounts (on Base the
 * wallet and `pay_to`; on Solana the ATAs the chain file derived). A reading that breaks this is
 * the source's error (`source_unusable`, step 4), never a verdict.
 */
const ofTheApproval = (r: ChainReading, input: JudgeInput): boolean => {
  const a = input.approved;
  const { payer, payee } = input.accounts;
  return (
    r.family === familyOf(a.network) &&
    r.network === a.network &&
    r.asset === a.asset &&
    input.transaction !== null &&
    r.transaction === transactionIdOf(a.network, input.transaction) &&
    r.payer_account === payer &&
    r.payee_account === payee &&
    (r.family !== "evm" || (payer === a.wallet && payee === a.pay_to))
  );
};

/**
 * The owner cross-check of a succeeded transaction (ADR-019a §3a.3): a transfer from or to the
 * payer's or the payee's account is owned by the wallet or `pay_to`. A mismatch is a fact of the
 * transaction (an owner changed inside it), terminal `unsupported_transaction` at step 8: never a
 * re-check, so a crafted transaction cannot hold one of the org's re-check slots. (A source that
 * leaves out both balance sides is the chain file's `unusable` answer, re-checked.)
 */
const ownersHold = (r: ChainReading, a: Approved, payer: string, payee: string): boolean => {
  const owned = (account: string, owner: string): boolean =>
    (account !== payer || owner === a.wallet) && (account !== payee || owner === a.pay_to);
  return r.transfers.every((t) => owned(t.from, t.from_owner) && owned(t.to, t.to_owner));
};

/**
 * The approval and the derived accounts are in their forms. Anything else is Levyrail's own error,
 * which never yields a verdict: `unknown`, with no source to blame.
 */
const approvalOk = (input: JudgeInput): boolean => {
  const a = input.approved;
  // The listed asset is part of the approval's form, so an unlisted one ends before the sources'
  // state (steps 3–6): it is Levyrail's own approval that cannot be checked (§3a.1).
  const evm = familyOf(a.network) === "evm";
  const form = evm ? EVM_ADDRESS : SOLANA_ADDRESS;
  return (
    (evm || solanaListedDecimals(a.network, a.asset) !== null) &&
    [a.wallet, a.pay_to, a.asset, input.accounts.payer, input.accounts.payee].every((x) =>
      form.test(x),
    ) &&
    AMOUNT.test(a.amount) &&
    a.amount !== "0" &&
    HEX64.test(a.nonce) &&
    Number.isSafeInteger(a.nonce_at_ms) &&
    a.nonce_at_ms > 0
  );
};

/**
 * Judge one bound reading that both sources agree on, from step 10 down (ADR-019a §3a.2, §3a.5).
 * The caller has already ended the source, agreement and existence steps.
 */
const judgeReading = (r: ChainReading, a: Approved, fallback: boolean): Judgement => {
  const none = (reason: ChainReason): Judgement => unknownOf(reason);
  if (r.facts.includes("unsupported_transaction_version"))
    return none("unsupported_transaction_version");
  if (r.facts.includes("unsupported_transaction")) return none("unsupported_transaction");
  // An amount that is not a canonical integer cannot be judged (§3a.1). A failed transaction is
  // judged on its binding only (§3a.5), so its transfers are not read. (The approval's own amount,
  // never zero, was checked by `judge`.)
  if (r.succeeded && !r.transfers.every((t) => AMOUNT.test(t.amount)))
    return none("unsupported_transaction");
  if (r.succeeded && !ownersHold(r, a, r.payer_account, r.payee_account))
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
    return held({
      result: "fail",
      reason: null,
      failed: ["failed_transaction"],
      transfer: null,
      terminal: true,
    });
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
    return held({ result: "fail", reason: null, failed, transfer: first, terminal: true });
  }
  if (big(t.amount) !== big(a.amount))
    return held({ result: "fail", reason: null, failed: ["amount"], transfer: t, terminal: true });
  return held({ result: "pass", reason: null, failed: [], transfer: t, terminal: true });
};

/**
 * The result of `chain_payment` for two sources' answers, in the order of ADR-019a §3a.5. The
 * endings over time (`not_found` after one hour, `finality_timeout`, `recheck_limit`) are the
 * re-check job's, outside this function.
 */
export const judge = (input: JudgeInput): Judgement => {
  const none = (reason: ChainReason): Judgement => unknownOf(reason);
  try {
    const family = familyOf(input.approved.network);
    if (!input.network_enabled) return none("network_disabled");
    const [x, y] = input.answers;
    // exactly the two configured sources (ADR-019 §2.6): anything else is a wiring error
    if (
      family === null ||
      input.answers.length !== 2 ||
      x === undefined ||
      y === undefined ||
      !labelOk(x.label) ||
      !labelOk(y.label)
    )
      return none("no_sources");
    // Two sources with one label are not independent: the second is unusable (ADR-019 §2.6),
    // re-checked, so the configuration shows as a stuck check; never a verdict.
    if (x.label === y.label) return none("source_unusable");
    // Levyrail's own malformed approval: never a verdict, and no source to blame.
    if (!approvalOk(input)) return none("unsupported_transaction");
    // No transaction (§3a.9), or a malformed id (§3.1): nothing to read, terminal at once, so it
    // wins over the sources' state.
    if (
      input.transaction === null ||
      transactionIdOf(input.approved.network, input.transaction) === null
    )
      return unknownOf("not_found", true);
    if (x.kind === "unreachable" || y.kind === "unreachable") return none("source_unreachable");
    if (x.kind === "unusable" || y.kind === "unusable") return none("source_unusable");
    // -32015 is Solana's answer only: on another family it is a source out of form (step 4)
    if (
      family !== "solana" &&
      (x.kind === "unsupported_version" || y.kind === "unsupported_version")
    )
      return none("source_unusable");
    // Step 4 before step 5: each reading is checked on its own before the two are compared.
    for (const s of [x, y])
      if (s.kind === "reading" && !(wellFormed(s.reading) && ofTheApproval(s.reading, input)))
        return none("source_unusable");
    if (x.kind === "reading" && y.kind === "reading") {
      if (jcs(x.reading) !== jcs(y.reading)) return none("sources_disagree");
      return judgeReading(x.reading, input.approved, input.solana_fallback);
    }
    // One finds it and the other does not: never `not_found`, never a pass on one source.
    // One -32015 beside a reading or a `not_found` is the same disagreement (§3a.6).
    if (x.kind !== y.kind) return none("sources_disagree");
    if (x.kind === "unsupported_version") return none("unsupported_transaction_version");
    return none("not_found");
  } catch {
    // Never a verdict, and never a throw, from input the judge could not handle.
    return none("source_unusable");
  }
};

const labelOk = (label: unknown): boolean => typeof label === "string" && SOURCE_LABEL.test(label);

/** Both readings usable and equal: the only reading the evidence shows. */
const agreed = (input: JudgeInput, p: unknown, q: unknown): p is ChainReading => {
  try {
    return (
      wellFormed(p) &&
      wellFormed(q) &&
      ofTheApproval(p, input) &&
      ofTheApproval(q, input) &&
      jcs(p) === jcs(q)
    );
  } catch {
    return false;
  }
};

/** The SHA-256 of a reading's canonical JSON (ADR-019a §3a.6). */
export const readingDigest = (r: ChainReading): string => jcsSha256(r);

/**
 * The private evidence of a judgement (spec §4.14a): what the agreed reading showed, the sources by
 * label, version and digest, never a URL or a key. `builder_codes` is Base's information read,
 * added by the chain file; `null` here. `null` as a whole when the approval's own network or nonce,
 * or the reported id, is out of its form: Levyrail's error, which no evidence can show; the caller
 * holds the check for manual review instead of storing a result.
 */
export const evidenceOf = (
  input: JudgeInput,
  j: Judgement,
  fetchedAt: string,
): ChainPaymentEvidence | null => {
  const a = input.approved;
  if (
    familyOf(a.network) === null ||
    !NETWORK.test(a.network) ||
    !HEX64.test(a.nonce) ||
    (input.transaction !== null && !ASCII_ID.test(input.transaction))
  )
    return null;
  if (input.transaction === null)
    // nothing was read (§3a.9)
    return {
      network: a.network,
      transaction: null,
      block: null,
      chain_specific: null,
      payer: null,
      payee: null,
      asset: null,
      amount: null,
      nonce: a.nonce,
      nonce_matched: null,
      final: null,
      sources: [],
      reason: j.reason,
      failed: [...j.failed],
      fetched_at: fetchedAt,
    };
  // Only a reading both sources agree on is shown; a disagreement shows none.
  const [x, y] = input.answers;
  const reading =
    x?.kind === "reading" && y?.kind === "reading" && agreed(input, x.reading, y.reading)
      ? x.reading
      : null;
  const t = j.transfer;
  const evm = familyOf(a.network) === "evm";
  const tx = transactionIdOf(a.network, input.transaction) ?? input.transaction;
  const fits = (s: string | null) => (s !== null && chainAddressFits(a.network, s) ? s : null);
  return {
    network: a.network,
    transaction: tx,
    block:
      reading === null
        ? null
        : { number: reading.block.number, hash: evm ? reading.block.hash : null },
    chain_specific:
      t === null || reading === null
        ? null
        : t.position.family === "evm"
          ? { family: "evm", log_index: t.position.log_index, builder_codes: null }
          : {
              family: "solana",
              outer: t.position.outer,
              inner: t.position.inner,
              recent_blockhash: reading.block.hash,
            },
    // (Solana's transfer names token accounts; the evidence names their owners)
    payer: t === null ? null : fits(t.from_owner),
    payee: t === null ? null : fits(t.to_owner),
    asset: t === null || reading === null ? null : fits(reading.asset),
    amount: t === null ? null : t.amount,
    nonce: a.nonce,
    // a failed transaction that binds matched the nonce without a transfer (§3a.5)
    nonce_matched:
      t !== null ? t.bound : reading?.succeeded === false && reading.failed_binds ? true : null,
    final: reading?.final ?? null,
    // a label out of its form is not shown (such sources were never judged: `no_sources`)
    sources: input.answers
      .slice(0, 2)
      .filter((s) => labelOk(s.label))
      .map((s) => ({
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

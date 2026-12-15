// Solana's part of the on-chain check `chain_payment` (ADR-019a §3, §3a; spec §4.14a): one reading
// per configured source, through the `chain_read` port only, normalised into the `ChainReading`
// that `judge` in `shared.ts` compares and judges. This file never decides a result. Every answer
// is untrusted: anything out of its form makes that source `unusable` (re-checked), never a
// verdict; a fact of the transaction itself (an owner, mint, amount or signer) is listed for the
// judge.
import { createHash } from "node:crypto";

import { type ChainReadAnswer, type ChainReadPort, type ChainSource, checkedCall } from "./port.js";
import {
  type Approved,
  CHAIN_FACTS,
  CHAIN_READING_VERSION,
  type ChainFact,
  type ChainReading,
  type ChainTransfer,
  type SourceAnswer,
  familyOf,
  nonceEncodings,
  transactionIdOf,
} from "./shared.js";

/** The classic SPL Token program: the only one whose transfers are read (ADR-019a §3.2). */
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
/** The Associated Token Account program, whose addresses ATA(w) and ATA(p) are (§3.3). */
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
/** SPL Memo v2, matched by program id only (§3a.4). */
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
/**
 * The decimals of the closed list's only Solana asset, USDC (§3.1, §3a.1). The approval does not
 * carry decimals; a second asset on the list needs them passed in (a question for the owner).
 */
export const USDC_DECIMALS = 6;

const U64_MAX = 2n ** 64n - 1n;
/** A canonical unsigned integer string, as `shared.ts` reads it (rule 1). */
const AMOUNT = /^(0|[1-9][0-9]{0,19})$/;
/** As `shared.ts`: a block time later than year 5138 means the unit is wrong. */
const MAX_BLOCK_SECONDS = 100_000_000_000;
/** The index bounds of the evidence's `outer` and `inner`. */
const MAX_INDEX = 65_535;
/** A message holds at most 256 accounts; a transaction at most 1232 bytes of data. */
const MAX_KEYS = 256;
const MAX_DATA = 2_048;

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]*$/;

const fromBase58 = (s: string): Uint8Array | null => {
  if (s.length > MAX_DATA || !BASE58.test(s)) return null;
  let n = 0n;
  for (const c of s) n = n * 58n + BigInt(ALPHABET.indexOf(c));
  const bytes: number[] = [];
  for (; n > 0n; n >>= 8n) bytes.push(Number(n & 0xffn));
  for (const c of s) {
    if (c !== "1") break;
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
};

const toBase58 = (bytes: Uint8Array): string => {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = "";
  for (; n > 0n; n /= 58n) s = `${ALPHABET[Number(n % 58n)] ?? ""}${s}`;
  for (const b of bytes) {
    if (b !== 0) break;
    s = `1${s}`;
  }
  return s;
};

/** A Solana address: base58 of exactly 32 bytes, case kept (§3.1). */
const isAddress = (x: unknown): x is string =>
  typeof x === "string" && x.length >= 32 && x.length <= 44 && fromBase58(x)?.length === 32;

// ---- Program-derived addresses (ed25519 arithmetic in `bigint`, no dependency) ----

const P = 2n ** 255n - 19n;
const pow = (b: bigint, e: bigint): bigint => {
  let r = 1n;
  for (let x = b % P, k = e; k > 0n; k >>= 1n, x = (x * x) % P) if (k & 1n) r = (r * x) % P;
  return r;
};
const D = (((-121665n * pow(121666n, P - 2n)) % P) + P) % P;

/**
 * The 32 bytes decode to a point of ed25519 as the runtime's `is_on_curve` reads them: `y` from the
 * low 255 bits, reduced, and on the curve when `(y² − 1) / (d·y² + 1)` is a square (or zero).
 */
const onCurve = (bytes: Uint8Array): boolean => {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i] ?? 0);
  y = (y & ((1n << 255n) - 1n)) % P;
  const y2 = (y * y) % P;
  const ratio = (((y2 - 1n + P) % P) * pow((D * y2 + 1n) % P, P - 2n)) % P;
  return ratio === 0n || pow(ratio, (P - 1n) / 2n) === 1n;
};

/** `findProgramAddress`: the first bump from 255 down whose hash is off the curve. */
const programAddress = (seeds: readonly Uint8Array[], program: Uint8Array): string | null => {
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash("sha256");
    for (const seed of seeds) h.update(seed);
    h.update(Uint8Array.of(bump)).update(program).update("ProgramDerivedAddress");
    const out = new Uint8Array(h.digest());
    if (!onCurve(out)) return toBase58(out);
  }
  return null;
};

/** ATA(owner) of the mint under the classic Token program; off-curve owners allowed (§3.3). */
export const associatedTokenAccount = (owner: string, mint: string): string | null => {
  if (!isAddress(owner) || !isAddress(mint)) return null;
  const bytes = (a: string) => fromBase58(a) ?? new Uint8Array();
  return programAddress([bytes(owner), bytes(TOKEN_PROGRAM), bytes(mint)], bytes(ATA_PROGRAM));
};

/**
 * ATA(w) and ATA(p) of the approval, for `JudgeInput.accounts` (§3a.3), or `null` when the
 * approval's wallet, `pay_to` or mint is not a Solana address.
 */
export const solanaAccounts = (a: Approved): { payer: string; payee: string } | null => {
  const payer = associatedTokenAccount(a.wallet, a.asset);
  const payee = associatedTokenAccount(a.pay_to, a.asset);
  return payer === null || payee === null ? null : { payer, payee };
};

// ---- Reading untrusted JSON ----

/** Thrown inside one source's read when its answer is out of form; ends as `unusable`. */
class Unusable extends Error {}
/** Thrown when the port gives no answer in time (or the transport failed). */
class Unreachable extends Error {}
const unusable = (): never => {
  throw new Unusable("unusable");
};

type Loose = Record<string, unknown>;
const object = (x: unknown): Loose => {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return unusable();
  return x as Loose;
};
const field = (o: Loose, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);
const list = (x: unknown, max = MAX_INDEX + 1): unknown[] =>
  Array.isArray(x) && x.length <= max ? (x as unknown[]) : unusable();
const key = (x: unknown): string => (isAddress(x) ? x : unusable());
const index = (x: unknown, below: number): number =>
  Number.isSafeInteger(x) && (x as number) >= 0 && (x as number) < below
    ? (x as number)
    : unusable();
const data = (x: unknown): string =>
  typeof x === "string" && x.length <= MAX_DATA && BASE58.test(x) ? x : unusable();
const sameList = (p: readonly unknown[], q: readonly unknown[]): boolean =>
  p.length === q.length && p.every((x, i) => x === q[i]);

/** Bytes read as UTF-8, or `null` when they are not valid UTF-8. */
const utf8 = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};

/** What both encodings of one `getTransaction` answer show, compared whole (§3a.3). */
interface Envelope {
  readonly slot: number;
  readonly time: number;
  readonly blockhash: string;
  readonly signatures: readonly string[];
  readonly failed: boolean;
  /** `"legacy"`, `0`, or a newer version this check does not read. */
  readonly version: "legacy" | number;
  readonly message: Loose;
  readonly meta: Loose;
}

const envelopeOf = (value: unknown, tx: string): Envelope => {
  const o = object(value);
  const slot = field(o, "slot");
  if (!Number.isSafeInteger(slot) || (slot as number) < 0) return unusable();
  // a `null` blockTime is `source_unusable`, re-checked (§3.5)
  const time = field(o, "blockTime");
  if (!Number.isSafeInteger(time) || (time as number) <= 0 || (time as number) >= MAX_BLOCK_SECONDS)
    return unusable();
  const version = field(o, "version");
  if (version !== "legacy" && !(Number.isSafeInteger(version) && (version as number) >= 0))
    return unusable();
  const t = object(field(o, "transaction"));
  const signatures = list(field(t, "signatures"), MAX_KEYS).map((s) =>
    typeof s === "string" && transactionIdOf("solana:", s) === s ? s : unusable(),
  );
  // the first signature is the transaction's id
  if (signatures[0] !== tx) return unusable();
  const message = object(field(t, "message"));
  const blockhash = key(field(message, "recentBlockhash"));
  const meta = object(field(o, "meta"));
  const err = field(meta, "err");
  if (err === undefined) return unusable();
  return {
    slot: slot as number,
    time: time as number,
    blockhash,
    signatures,
    failed: err !== null,
    version: version as "legacy" | number,
    message,
    meta,
  };
};

/** The raw (`json`) message: the full key list, how many are static, how many signed. */
interface RawMessage {
  readonly keys: readonly string[];
  readonly statics: number;
  readonly signers: number;
  readonly outer: readonly { program: number; accounts: readonly number[]; data: string }[];
}

const rawMessageOf = (e: Envelope): RawMessage => {
  const m = e.message;
  const statics = list(field(m, "accountKeys"), MAX_KEYS).map(key);
  const header = object(field(m, "header"));
  const signers = index(field(header, "numRequiredSignatures"), statics.length + 1);
  if (signers === 0 || signers !== e.signatures.length) return unusable();
  // the loaded addresses follow the static keys: writable ones first, then read-only (§3a.3)
  let writable = 0;
  let readonly = 0;
  const lookups = field(m, "addressTableLookups");
  if (lookups !== undefined && lookups !== null)
    for (const l of list(lookups, MAX_KEYS).map(object)) {
      key(field(l, "accountKey"));
      writable += list(field(l, "writableIndexes"), MAX_KEYS).map((i) => index(i, 256)).length;
      readonly += list(field(l, "readonlyIndexes"), MAX_KEYS).map((i) => index(i, 256)).length;
    }
  if (e.version === "legacy" && writable + readonly > 0) return unusable();
  const loaded = field(e.meta, "loadedAddresses");
  let loadedKeys: string[] = [];
  if (loaded !== undefined || writable + readonly > 0) {
    const lo = object(loaded);
    const w = list(field(lo, "writable"), MAX_KEYS).map(key);
    const r = list(field(lo, "readonly"), MAX_KEYS).map(key);
    if (w.length !== writable || r.length !== readonly) return unusable();
    loadedKeys = [...w, ...r];
  }
  const keys = [...statics, ...loadedKeys];
  if (keys.length > MAX_KEYS || new Set(keys).size !== keys.length) return unusable();
  const outer = list(field(m, "instructions")).map((x) => {
    const ix = object(x);
    return {
      program: index(field(ix, "programIdIndex"), keys.length),
      accounts: list(field(ix, "accounts"), MAX_KEYS).map((i) => index(i, keys.length)),
      data: data(field(ix, "data")),
    };
  });
  return { keys, statics: statics.length, signers, outer };
};

/** The `jsonParsed` message's key list, which already holds the loaded addresses (§3.2). */
const parsedKeysOf = (e: Envelope): string[] =>
  list(field(e.message, "accountKeys"), MAX_KEYS).map((x) => key(field(object(x), "pubkey")));

/** Both answers agree on signatures, slot, recent blockhash, version, time and success. */
const sameEnvelope = (parsed: Envelope, raw: Envelope): void => {
  if (
    parsed.slot !== raw.slot ||
    // not listed in §3a.3, but the reading holds it: a source must give one time (conservative)
    parsed.time !== raw.time ||
    parsed.blockhash !== raw.blockhash ||
    parsed.version !== raw.version ||
    parsed.failed !== raw.failed ||
    !sameList(parsed.signatures, raw.signatures)
  )
    unusable();
};

/**
 * Both answers of one source describe the same transaction (§3a.3): the envelope, the ordered key
 * list, the outer program ids, the accounts and data of each instruction `jsonParsed` left
 * unparsed, and the text of each Memo v2 at its index.
 */
const sameTransaction = (parsed: Envelope, raw: Envelope, rm: RawMessage): void => {
  sameEnvelope(parsed, raw);
  if (!sameList(parsedKeysOf(parsed), rm.keys)) unusable();
  const outer = list(field(parsed.message, "instructions")).map(object);
  if (outer.length !== rm.outer.length) unusable();
  outer.forEach((ix, i) => {
    const r = rm.outer[i] ?? unusable();
    const program = rm.keys[r.program];
    if (key(field(ix, "programId")) !== program) unusable();
    const text = field(ix, "parsed");
    if (text === undefined) {
      const accounts = list(field(ix, "accounts"), MAX_KEYS).map(key);
      const raws = r.accounts.map((a) => rm.keys[a]);
      if (!sameList(accounts, raws) || data(field(ix, "data")) !== r.data) unusable();
    } else if (program === MEMO_PROGRAM) {
      const bytes = fromBase58(r.data);
      if (typeof text !== "string" || bytes === null || utf8(bytes) !== text) unusable();
    }
  });
};

/** One SPL Token `transfer` or `transferChecked` as `jsonParsed` gives it. */
interface Token {
  readonly source: string;
  readonly destination: string;
  readonly amount: string;
  /** `transferChecked` only. */
  readonly mint: string | null;
  readonly decimals: number | null;
  /** The signing authority, or `null` for a multisig (§3.3). */
  readonly authority: string | null;
  readonly outer: number;
  readonly inner: number | null;
}

/**
 * The instruction as a Token transfer, `null` when it is none, `"unparsed"` when the Token program
 * is named without `parsed` (§3.2). Token-2022 and every other program are not read.
 */
const tokenOf = (ix: Loose, outer: number, inner: number | null): Token | null | "unparsed" => {
  if (key(field(ix, "programId")) !== TOKEN_PROGRAM) return null;
  const parsed = field(ix, "parsed");
  if (parsed === undefined) return "unparsed";
  const p = object(parsed);
  const type = field(p, "type");
  if (typeof type !== "string") return unusable();
  if (type !== "transfer" && type !== "transferChecked") return null;
  const info = object(field(p, "info"));
  const authority = field(info, "authority");
  const multisig = field(info, "multisigAuthority");
  // exactly one of a single authority and a multisig
  if ((authority === undefined) === (multisig === undefined)) return unusable();
  if (multisig !== undefined) {
    key(multisig);
    list(field(info, "signers"), 11).map(key);
  }
  let amount: unknown;
  let mint: string | null = null;
  let decimals: number | null = null;
  if (type === "transferChecked") {
    const t = object(field(info, "tokenAmount"));
    // the raw integer string only; `uiAmount` and `uiAmountString` are never read (§3a.1)
    amount = field(t, "amount");
    mint = key(field(info, "mint"));
    decimals = index(field(t, "decimals"), 256);
  } else amount = field(info, "amount");
  if (typeof amount !== "string" || amount.length > 100) return unusable();
  return {
    source: key(field(info, "source")),
    destination: key(field(info, "destination")),
    amount,
    mint,
    decimals,
    authority: authority === undefined ? null : key(authority),
    outer,
    inner,
  };
};

/** Every Token transfer of the `jsonParsed` read, outer then its inner ones, in order. */
const transfersOf = (parsed: Envelope, succeeded: boolean): Token[] => {
  const outer = list(field(parsed.message, "instructions")).map(object);
  const groups = new Map<number, Loose[]>();
  for (const g of list(field(parsed.meta, "innerInstructions")).map(object)) {
    const at = index(field(g, "index"), outer.length);
    if (groups.has(at)) unusable();
    groups.set(at, list(field(g, "instructions")).map(object));
  }
  const out: Token[] = [];
  const take = (ix: Loose, i: number, j: number | null) => {
    const t = tokenOf(ix, i, j);
    // an unparsed Token instruction could hide a transfer; a failed one skips this (§3a.3)
    if (t === "unparsed") {
      if (succeeded) unusable();
    } else if (t !== null) out.push(t);
  };
  outer.forEach((ix, i) => {
    take(ix, i, null);
    (groups.get(i) ?? []).forEach((inner, j) => {
      take(inner, i, j);
    });
  });
  return out;
};

interface Balance {
  readonly mint: string;
  readonly owner: string;
}

const balancesOf = (x: unknown, keys: readonly string[]): Map<string, Balance> => {
  const out = new Map<string, Balance>();
  for (const b of list(x, MAX_KEYS).map(object)) {
    const account = keys[index(field(b, "accountIndex"), keys.length)] ?? unusable();
    if (out.has(account)) unusable();
    out.set(account, { mint: key(field(b, "mint")), owner: key(field(b, "owner")) });
  }
  return out;
};

/**
 * The binding memo (§3.3, §3a.4): exactly one outer Memo v2, a static program key, after every
 * transfer from ATA(w); its data the nonce as 64 hex; its only account the wallet, a static key
 * and a signer. Memo v1 and inner memos do not count.
 */
const binds = (rm: RawMessage, wallet: string, memo: string, fromPayer: Token[]): boolean => {
  const memos = rm.outer.flatMap((ix, i) => (rm.keys[ix.program] === MEMO_PROGRAM ? [i] : []));
  const at = memos[0];
  const ix = at === undefined ? undefined : rm.outer[at];
  if (memos.length !== 1 || at === undefined || ix === undefined) return false;
  const [account] = ix.accounts;
  const bytes = fromBase58(ix.data);
  return (
    ix.program < rm.statics &&
    ix.accounts.length === 1 &&
    account !== undefined &&
    // a signer's index is below the signer count, so it is a static key too
    account < rm.signers &&
    rm.keys[account] === wallet &&
    bytes !== null &&
    utf8(bytes) === memo &&
    fromPayer.every((t) => t.outer < at)
  );
};

/** One call through the port, after `checkedCall`; only an `ok` answer's value comes back. */
const ask = async (
  port: ChainReadPort,
  source: ChainSource,
  method: string,
  params: unknown[],
): Promise<unknown> => {
  const checked = checkedCall("solana", { method, params });
  if (checked === null) return unusable();
  let answer: ChainReadAnswer;
  try {
    answer = await port(source, checked);
  } catch {
    // the port promises an answer; a rejection is the transport's failure, read again later
    throw new Unreachable("unreachable");
  }
  if (answer.result === "ok") return answer.value;
  if (answer.code === "unreachable") throw new Unreachable("unreachable");
  // `refused` (a call not on the list, never sent) and `unusable` alike. An RPC error for a newer
  // transaction version (§3.2) also arrives here: the port does not pass its code on.
  return unusable();
};

const readTransaction = (
  port: ChainReadPort,
  source: ChainSource,
  tx: string,
  encoding: "json" | "jsonParsed",
) =>
  ask(port, source, "getTransaction", [
    tx,
    { commitment: "finalized", encoding, maxSupportedTransactionVersion: 0 },
  ]);

/** The facts in the one order of `CHAIN_FACTS`, each once. */
const ordered = (facts: Set<ChainFact>): ChainFact[] => CHAIN_FACTS.filter((f) => facts.has(f));

interface Context {
  readonly approved: Approved;
  readonly tx: string;
  readonly memo: string;
  readonly payer: string;
  readonly payee: string;
}

/**
 * The listed transfers of a succeeded transaction (§3a.2), their owners cross-checked (§3a.3), and
 * the facts of §3a.1 and §3.3 they show.
 */
const listedOf = (
  tokens: Token[],
  parsed: Envelope,
  keys: readonly string[],
  c: Context,
  bound: boolean,
  facts: Set<ChainFact>,
): ChainTransfer[] => {
  const a = c.approved;
  const pre = balancesOf(field(parsed.meta, "preTokenBalances"), keys);
  const post = balancesOf(field(parsed.meta, "postTokenBalances"), keys);
  const ownerOf = (account: string): string => {
    const sides = [pre.get(account), post.get(account)].filter((b) => b !== undefined);
    const [first] = sides;
    // neither side: a source that leaves out a balance it must hold
    if (first === undefined) return unusable();
    const derived = account === c.payer ? a.wallet : account === c.payee ? a.pay_to : first.owner;
    // for another account, both sides give the first side's owner
    const holds = sides.every((b) => b.mint === a.asset && b.owner === derived);
    if (!holds) facts.add("unsupported_transaction");
    return holds ? derived : first.owner;
  };
  const listed = tokens.filter((t) =>
    [t.source, t.destination].some((x) => x === c.payer || x === c.payee),
  );
  return listed.map((t) => {
    // §3a.1 names a `transferChecked` from ATA(w); a listed one with another mint or decimals is
    // impossible in a succeeded transaction, so the same fact is used for any listed (conservative)
    if (t.mint !== null && (t.mint !== a.asset || t.decimals !== USDC_DECIMALS))
      facts.add("unsupported_transaction");
    let amount = t.amount;
    if (!AMOUNT.test(amount) || BigInt(amount) > U64_MAX) {
      facts.add("unsupported_transaction");
      // the judge ends at the fact; a string of the reading's form stands in
      amount = "0";
    }
    const fromPayer = t.source === c.payer;
    // the wallet itself must sign: a delegate or a multisig is `unsupported_signer` (§3.3)
    if (fromPayer && t.authority !== a.wallet) facts.add("unsupported_signer");
    return {
      from: t.source,
      to: t.destination,
      from_owner: ownerOf(t.source),
      to_owner: ownerOf(t.destination),
      amount,
      bound: bound && fromPayer,
      position: { family: "solana", outer: t.outer, inner: t.inner },
    };
  });
};

/**
 * One source's answer (ADR-019a §3.2, §3.5, §3a.3): the genesis hash (another network is
 * `unusable`), then `getTransaction` in `jsonParsed` and in `json`, both `finalized` and at most
 * version 0. Both `null` is `not_found`; one `null`, or two answers of different transactions, is
 * `unusable`. An answer at `finalized` is final: `pending_finality` does not occur on Solana.
 */
const readSource = async (
  port: ChainReadPort,
  source: ChainSource,
  c: Context,
): Promise<SourceAnswer> => {
  const label = source.label;
  const a = c.approved;
  try {
    if (source.family !== "solana" || source.network !== a.network) return unusable();
    const genesis = key(await ask(port, source, "getGenesisHash", []));
    const network = `solana:${genesis.slice(0, 32)}`;
    if (network !== a.network) return unusable();
    const rawParsed = await readTransaction(port, source, c.tx, "jsonParsed");
    const rawJson = await readTransaction(port, source, c.tx, "json");
    if (rawParsed === null && rawJson === null) return { label, kind: "not_found" };
    const parsed = envelopeOf(rawParsed, c.tx);
    const raw = envelopeOf(rawJson, c.tx);
    const base = {
      version: CHAIN_READING_VERSION,
      family: "solana",
      network,
      asset: a.asset,
      transaction: c.tx,
      payer_account: c.payer,
      payee_account: c.payee,
      succeeded: !raw.failed,
      final: true,
      block: { number: String(raw.slot), hash: raw.blockhash, time: raw.time },
    } as const;
    if (raw.version !== "legacy" && raw.version > 0) {
      // a version this check does not read: its message is not parsed (§3.2), only compared
      sameEnvelope(parsed, raw);
      const facts: ChainFact[] = ["unsupported_transaction_version"];
      const reading: ChainReading = { ...base, failed_binds: false, transfers: [], facts };
      return { label, kind: "reading", reading };
    }
    const rm = rawMessageOf(raw);
    sameTransaction(parsed, raw, rm);
    const succeeded = !raw.failed;
    const tokens = transfersOf(parsed, succeeded);
    // a failed transaction's placement rests on the transfers `jsonParsed` could parse (§3a.3)
    const fromPayer = tokens.filter((t) => t.source === c.payer);
    const bound = binds(rm, a.wallet, c.memo, fromPayer);
    const facts = new Set<ChainFact>();
    // a failed transaction is judged on its binding only and moved nothing (§3a.5)
    const transfers = succeeded ? listedOf(tokens, parsed, rm.keys, c, bound, facts) : [];
    const reading: ChainReading = {
      ...base,
      failed_binds: !succeeded && bound,
      transfers,
      facts: ordered(facts),
    };
    return { label, kind: "reading", reading };
  } catch (e) {
    if (e instanceof Unreachable) return { label, kind: "unreachable" };
    return { label, kind: "unusable" };
  }
};

/**
 * The answers of Solana's sources for `judge` (`JudgeInput.answers`), one per source, in the order
 * given, the sources read in parallel. `approved` is the approved snapshot; `transaction` is the
 * signature as reported. The caller passes `solanaAccounts(approved)` as `JudgeInput.accounts`.
 * Nothing is read when the id is not a Solana signature, the approval is out of form or the
 * sources are not exactly two: `judge` ends those at once whatever the answers say, so each is
 * `unusable` without a call. The caller does not call this while the network's switch is off.
 */
export const readSolana = async (
  port: ChainReadPort,
  sources: readonly ChainSource[],
  approved: Approved,
  transaction: string,
): Promise<SourceAnswer[]> => {
  const none = () => sources.map((s): SourceAnswer => ({ label: s.label, kind: "unusable" }));
  const tx = transactionIdOf(approved.network, transaction);
  const accounts = solanaAccounts(approved);
  if (tx === null || familyOf(approved.network) !== "solana" || accounts === null) return none();
  if (sources.length !== 2) return none();
  let memo: string;
  try {
    memo = nonceEncodings(approved.nonce).memo;
  } catch {
    return none();
  }
  const c: Context = { approved, tx, memo, payer: accounts.payer, payee: accounts.payee };
  return Promise.all(sources.map((s) => readSource(port, s, c)));
};

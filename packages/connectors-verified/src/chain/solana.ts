// Solana's part of the on-chain check `chain_payment` (ADR-019a §3, §3a; spec §4.14a): one reading
// per configured source, through the `chain_read` port only, normalised into the `ChainReading`
// that `judge` in `shared.ts` compares and judges. This file never decides a result. Every answer
// is untrusted: anything out of its form makes that source `unusable` (re-checked), never a
// verdict; a fact of the transaction itself (an owner, mint, amount or signer) is listed for the
// judge.
import {
  type ChainReadAnswer,
  type ChainReadPort,
  type ChainSource,
  checkedCall,
  rpcCodeOf,
} from "./port.js";
import { TOKEN_PROGRAM, fromBase58, isAddress, solanaAccounts } from "./solana-accounts.js";
import {
  type Approved,
  CHAIN_FACTS,
  CHAIN_READING_VERSION,
  type ChainFact,
  type ChainReading,
  type ChainTransfer,
  type SourceAnswer,
  familyOf,
  solanaListedDecimals,
  nonceEncodings,
  transactionIdOf,
} from "./shared.js";

/** SPL Memo v2, matched by program id only (§3a.4). */
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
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
/**
 * An inner (CPI) instruction carries up to 10 KiB of data, about 13,990 base58 characters; it is
 * only compared as text, never decoded, unless it is a Token or memo instruction.
 */
const MAX_INNER_DATA = 14_000;

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]*$/;

// ---- Reading untrusted JSON ----

/** Thrown inside one source's read when its answer is out of form; ends as `unusable`. */
class Unusable extends Error {}
/** Thrown when the port gives no answer in time (or the transport failed). */
class Unreachable extends Error {}
/** A `getTransaction` answer of -32015: the transaction's version is above the one asked for. */
const NEWER = Symbol("newer version");
/** Solana's JSON-RPC error for a transaction version above `maxSupportedTransactionVersion`. */
export const RPC_UNSUPPORTED_VERSION = -32015;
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
const data = (x: unknown, max = MAX_DATA): string =>
  typeof x === "string" && x.length <= max && BASE58.test(x) ? x : unusable();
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

/** One raw (`json`) instruction: indices into the full key list, and its base58 data. */
interface RawIx {
  readonly program: number;
  readonly accounts: readonly number[];
  readonly data: string;
}

/** The raw (`json`) message: the full key list, how many are static, how many signed. */
interface RawMessage {
  readonly keys: readonly string[];
  readonly statics: number;
  readonly signers: number;
  readonly outer: readonly RawIx[];
  /** `meta.innerInstructions` by outer index. */
  readonly inner: ReadonlyMap<number, readonly RawIx[]>;
}

/** `meta.innerInstructions` by outer index: each index below `outer` and at most once. */
const groupsOf = <T>(x: unknown, outer: number, each: (ix: Loose) => T): Map<number, T[]> => {
  const groups = new Map<number, T[]>();
  for (const g of list(x).map(object)) {
    const at = index(field(g, "index"), outer);
    if (groups.has(at)) unusable();
    groups.set(
      at,
      list(field(g, "instructions")).map((ix) => each(object(ix))),
    );
  }
  return groups;
};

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
  const rawIx =
    (max: number) =>
    (ix: Loose): RawIx => ({
      program: index(field(ix, "programIdIndex"), keys.length),
      accounts: list(field(ix, "accounts"), MAX_KEYS).map((i) => index(i, keys.length)),
      data: data(field(ix, "data"), max),
    });
  const outer = list(field(m, "instructions")).map((x) => rawIx(MAX_DATA)(object(x)));
  const inner = groupsOf(field(e.meta, "innerInstructions"), outer.length, rawIx(MAX_INNER_DATA));
  return { keys, statics: statics.length, signers, outer, inner };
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

/** The u64 at `at`, little-endian (rule 1: never a `number`). */
const u64At = (bytes: Uint8Array, at: number): bigint => {
  let n = 0n;
  for (let i = 7; i >= 0; i -= 1) n = (n << 8n) | BigInt(bytes[at + i] ?? 0);
  return n;
};

/**
 * The classic Token instruction types, as `jsonParsed` names them, that move no tokens, each with
 * its SPL Token tag (the first data byte, which must match, §3a.3): setting up an account, a mint
 * or a multisig (the inner instructions of creating an ATA among them), revoking a delegate,
 * freezing or thawing, and the read-only queries. Every other type is read as unparsed (ADR-019a
 * §3a.3, a tightening): `approve` and `approveChecked` leave a standing delegate on the account,
 * which a reading cannot show; `mintTo`, `burn` and their checked forms change a balance;
 * `closeAccount` and `syncNative` move a native account's lamports, which are its tokens;
 * `setAuthority` can hand an account to another owner; and a type not known here could move
 * anything.
 */
const MOVES_NO_TOKENS: ReadonlyMap<string, number> = new Map([
  ["initializeMint", 0],
  ["initializeAccount", 1],
  ["initializeMultisig", 2],
  ["revoke", 5],
  ["freezeAccount", 10],
  ["thawAccount", 11],
  ["initializeAccount2", 16],
  ["initializeAccount3", 18],
  ["initializeMultisig2", 19],
  ["initializeMint2", 20],
  ["getAccountDataSize", 21],
  ["initializeImmutableOwner", 22],
  ["amountToUiAmount", 23],
  ["uiAmountToAmount", 24],
]);

/**
 * A Token `transfer` or `transferChecked` as `jsonParsed` gives it, tied to the raw instruction
 * (a tightening of §3a.3): the tag (3 or 12) and length of the data, its u64 amount and the
 * decimals byte, and the source, mint, destination and authority (or multisig and its signers)
 * at their account positions. A type read as moving nothing must carry its own tag; any other
 * type is left to `tokenOf`.
 */
const sameToken = (p: Loose, r: RawIx, keys: readonly string[]): void => {
  const type = field(p, "type");
  const checked = type === "transferChecked";
  if (!checked && type !== "transfer") {
    // a type read as moving nothing must have its own tag in the raw data
    const tag = typeof type === "string" ? MOVES_NO_TOKENS.get(type) : undefined;
    if (tag !== undefined && fromBase58(r.data)?.[0] !== tag) unusable();
    return;
  }
  const bytes = fromBase58(r.data) ?? unusable();
  // exactly 9 or 10 bytes: the classic program ignores trailing bytes, but a reading refuses them
  // (a deliberate fail-closed choice)
  if (bytes.length !== (checked ? 10 : 9) || bytes[0] !== (checked ? 12 : 3)) unusable();
  const info = object(field(p, "info"));
  const at = (n: number): string => keys[r.accounts[n] ?? unusable()] ?? unusable();
  const names = checked ? ["source", "mint", "destination"] : ["source", "destination"];
  names.forEach((name, n) => {
    if (field(info, name) !== at(n)) unusable();
  });
  const multisig = field(info, "multisigAuthority");
  const signers = multisig === undefined ? [] : list(field(info, "signers"), 11);
  const authority = multisig ?? field(info, "authority");
  if (authority !== at(names.length)) unusable();
  const rest = r.accounts.slice(names.length + 1).map((a) => keys[a]);
  if (!sameList(signers, rest)) unusable();
  const amount = checked
    ? field(object(field(info, "tokenAmount")), "amount")
    : field(info, "amount");
  // an amount out of form or over a u64 is never a pass (§3a.1) and is kept as written; any other
  // must be the raw one
  if (typeof amount === "string" && AMOUNT.test(amount)) {
    const n = BigInt(amount);
    if (n <= U64_MAX && n !== u64At(bytes, 1)) unusable();
  }
  if (checked && field(object(field(info, "tokenAmount")), "decimals") !== bytes[9]) unusable();
};

/**
 * One instruction of both reads (§3a.3): the same program id; where `jsonParsed` left it unparsed,
 * the same accounts and data; a Memo v2's text the UTF-8 of the raw data; a Token transfer tied
 * to the raw one.
 */
const sameInstruction = (ix: Loose, r: RawIx, keys: readonly string[], max: number): void => {
  const program = keys[r.program];
  if (key(field(ix, "programId")) !== program) unusable();
  const text = field(ix, "parsed");
  if (text === undefined) {
    const accounts = list(field(ix, "accounts"), MAX_KEYS).map(key);
    const raws = r.accounts.map((a) => keys[a]);
    if (!sameList(accounts, raws) || data(field(ix, "data"), max) !== r.data) unusable();
  } else if (program === MEMO_PROGRAM) {
    const bytes = fromBase58(r.data);
    if (typeof text !== "string" || bytes === null || utf8(bytes) !== text) unusable();
  } else if (program === TOKEN_PROGRAM) sameToken(object(text), r, keys);
};

/**
 * Both answers of one source describe the same transaction (§3a.3): the envelope, the ordered key
 * list, and each outer instruction and each inner one, at its position, as `sameInstruction`.
 */
const sameTransaction = (parsed: Envelope, raw: Envelope, rm: RawMessage): void => {
  sameEnvelope(parsed, raw);
  if (!sameList(parsedKeysOf(parsed), rm.keys)) unusable();
  const outer = list(field(parsed.message, "instructions")).map(object);
  if (outer.length !== rm.outer.length) unusable();
  outer.forEach((ix, i) => {
    sameInstruction(ix, rm.outer[i] ?? unusable(), rm.keys, MAX_DATA);
  });
  const inner = groupsOf(field(parsed.meta, "innerInstructions"), outer.length, (ix) => ix);
  if (inner.size !== rm.inner.size) unusable();
  for (const [at, group] of inner) {
    const raws = rm.inner.get(at) ?? unusable();
    if (group.length !== raws.length) unusable();
    group.forEach((ix, j) => {
      sameInstruction(ix, raws[j] ?? unusable(), rm.keys, MAX_INNER_DATA);
    });
  }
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
 * is named without `parsed` (§3.2) or with a type not known to move no tokens (§3a.3): either
 * could hide a transfer. Token-2022 and every other program are not read.
 */
const tokenOf = (ix: Loose, outer: number, inner: number | null): Token | null | "unparsed" => {
  if (key(field(ix, "programId")) !== TOKEN_PROGRAM) return null;
  const parsed = field(ix, "parsed");
  if (parsed === undefined) return "unparsed";
  const p = object(parsed);
  const type = field(p, "type");
  if (typeof type !== "string") return unusable();
  if (type !== "transfer" && type !== "transferChecked")
    return MOVES_NO_TOKENS.has(type) ? null : "unparsed";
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

/**
 * Every Token transfer of the `jsonParsed` read, outer then its inner ones, in order. In a failed
 * transaction an unparsed Token instruction is skipped (§3a.3), and the outer index it sits under
 * is listed in `unparsed`: the binding must come after it too (§3a.4).
 */
const transfersOf = (
  parsed: Envelope,
  succeeded: boolean,
): { tokens: Token[]; unparsed: number[] } => {
  const outer = list(field(parsed.message, "instructions")).map(object);
  const groups = groupsOf(field(parsed.meta, "innerInstructions"), outer.length, (ix) => ix);
  const out: Token[] = [];
  const unparsed: number[] = [];
  const take = (ix: Loose, i: number, j: number | null) => {
    const t = tokenOf(ix, i, j);
    // an unparsed Token instruction (or one of an unknown type) could hide a transfer; a failed
    // transaction skips this (§3a.3)
    if (t === "unparsed") {
      if (succeeded) unusable();
      unparsed.push(i);
    } else if (t !== null) out.push(t);
  };
  outer.forEach((ix, i) => {
    take(ix, i, null);
    (groups.get(i) ?? []).forEach((inner, j) => {
      take(inner, i, j);
    });
  });
  return { tokens: out, unparsed };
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
 * transfer from ATA(w) and after every Token instruction left unparsed (it could be one); its data
 * the nonce as 64 hex; its only account the wallet, a static key and a signer. Memo v1 and inner
 * memos do not count.
 */
const binds = (
  rm: RawMessage,
  wallet: string,
  memo: string,
  fromPayer: Token[],
  unparsed: readonly number[],
): boolean => {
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
    fromPayer.every((t) => t.outer < at) &&
    unparsed.every((i) => i < at)
  );
};

/** One call through the port, after `checkedCall`; only an `ok` answer's value comes back. */
const ask = async (
  port: ChainReadPort,
  source: ChainSource,
  method: string,
  params: unknown[],
  newerVersion = false,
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
  // -32015 counts only where the caller allows it: `getTransaction`
  if (newerVersion && rpcCodeOf(answer) === RPC_UNSUPPORTED_VERSION) return NEWER;
  // `refused` (a call not on the list, never sent) and `unusable` alike
  return unusable();
};

const readTransaction = (
  port: ChainReadPort,
  source: ChainSource,
  tx: string,
  encoding: "json" | "jsonParsed",
) =>
  ask(
    port,
    source,
    "getTransaction",
    [tx, { commitment: "finalized", encoding, maxSupportedTransactionVersion: 0 }],
    true,
  );

/** The facts in the one order of `CHAIN_FACTS`, each once. */
const ordered = (facts: Set<ChainFact>): ChainFact[] => CHAIN_FACTS.filter((f) => facts.has(f));

interface Context {
  readonly approved: Approved;
  readonly tx: string;
  readonly memo: string;
  readonly payer: string;
  readonly payee: string;
  /** The listed asset's decimals, from the asset registry (§3a.1). */
  readonly decimals: number;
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
    if (t.mint !== null && (t.mint !== a.asset || t.decimals !== c.decimals))
      facts.add("unsupported_transaction");
    const amount = t.amount;
    // kept as the source wrote it (at most 100 characters), so two sources still compare it
    if (!AMOUNT.test(amount) || BigInt(amount) > U64_MAX) facts.add("unsupported_transaction");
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
  const label = labelOf(source);
  const a = c.approved;
  try {
    if (source.family !== "solana" || source.network !== a.network) return unusable();
    const genesis = key(await ask(port, source, "getGenesisHash", []));
    const network = `solana:${genesis.slice(0, 32)}`;
    if (network !== a.network) return unusable();
    const rawParsed = await readTransaction(port, source, c.tx, "jsonParsed");
    const rawJson = await readTransaction(port, source, c.tx, "json");
    if (rawParsed === null && rawJson === null) return { label, kind: "not_found" };
    // -32015 from both reads only; beside an answer it is two reads that differ (§3a.3)
    if (rawParsed === NEWER || rawJson === NEWER)
      return rawParsed === rawJson ? { label, kind: "unsupported_version" } : unusable();
    // The whole envelope is required, of a newer version too: an answer out of form is never a
    // result, even one that would only say "a newer version".
    const parsed = envelopeOf(rawParsed, c.tx);
    const raw = envelopeOf(rawJson, c.tx);
    if (raw.version !== "legacy" && raw.version > 0) {
      // a version above the one asked for: the same answer as -32015 once both reads agree on the
      // envelope, so a source that sends the body and one that sends the error agree (§3a.6)
      sameEnvelope(parsed, raw);
      return { label, kind: "unsupported_version" };
    }
    const rm = rawMessageOf(raw);
    sameTransaction(parsed, raw, rm);
    const succeeded = !raw.failed;
    const { tokens, unparsed } = transfersOf(parsed, succeeded);
    // a failed transaction's placement rests on the transfers `jsonParsed` could parse, and on the
    // Token instructions it could not (§3a.3, §3a.4)
    const fromPayer = tokens.filter((t) => t.source === c.payer);
    const bound = binds(rm, a.wallet, c.memo, fromPayer, unparsed);
    const facts = new Set<ChainFact>();
    // a failed transaction is judged on its binding only and moved nothing (§3a.5)
    const transfers = succeeded ? listedOf(tokens, parsed, rm.keys, c, bound, facts) : [];
    const reading: ChainReading = {
      version: CHAIN_READING_VERSION,
      family: "solana",
      network,
      asset: a.asset,
      transaction: c.tx,
      payer_account: c.payer,
      payee_account: c.payee,
      succeeded,
      final: true,
      block: { number: String(raw.slot), hash: raw.blockhash, time: raw.time },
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

/** A source's label, or `""` for a source out of form (which is then `unusable`). */
const labelOf = (s: unknown): string => {
  const label = typeof s === "object" && s !== null ? field(s as Loose, "label") : undefined;
  return typeof label === "string" ? label : "";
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
  const none = (): SourceAnswer[] =>
    Array.isArray(sources)
      ? sources.map((s): SourceAnswer => ({ label: labelOf(s), kind: "unusable" }))
      : [];
  let c: Context;
  // an approval or a source list out of form is read as nothing, never a throw
  try {
    const tx = transactionIdOf(approved.network, transaction);
    const accounts = solanaAccounts(approved);
    if (tx === null || familyOf(approved.network) !== "solana" || accounts === null) return none();
    // another asset than the listed USDC: `judge` ends it `unsupported_transaction` (§3a.1)
    const decimals = solanaListedDecimals(approved.network, approved.asset);
    if (decimals === null || sources.length !== 2) return none();
    const { memo } = nonceEncodings(approved.nonce);
    c = { approved, tx, memo, payer: accounts.payer, payee: accounts.payee, decimals };
  } catch {
    return none();
  }
  return Promise.all(sources.map((s) => readSource(port, s, c)));
};

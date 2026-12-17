// The write port `anchor_send` on Solana (ADR-023 §5.1, §5.3): the anchor record as one SPL Memo v2
// instruction in a legacy transaction whose only signer, and fee payer, is the anchor key, built
// and signed locally, and the guard the port runs on every call before it leaves. A transaction
// is decoded and its signature verified; anything that is not that memo, beside at most one
// compute-unit limit and one compute-unit price, from the configured address is refused. Pure: no
// network, no clock, no database; the worker supplies the transport and records the attempt
// (with the blockhash and its `lastValidBlockHeight`) before it sends.
// Not checked here, and the worker's matter:
// - the cluster: a legacy transaction is bound to one only by its blockhash, so the worker ties
//   the source it sends to with the configured network;
// - the fees: the compute-unit limit is bounded (1 to 1,400,000, the per-transaction maximum), but
//   not the price; the worker's spending cap of §5.3 item 6 bounds what one send may cost.
import { ed25519 } from "@noble/curves/ed25519";
import type { ChainCall } from "./port.js";
import { fromBase58, isAddress, toBase58 } from "./solana-accounts.js";
import { MEMO_PROGRAM } from "./solana.js";

export const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";

/** What the port may send on Solana, and nothing else (ADR-023 §5.3). */
export const ANCHOR_SEND_SOLANA_METHODS = [
  "getLatestBlockhash",
  "getBalance",
  "getBlockHeight",
  "sendTransaction",
] as const;

/** The packet limit of a Solana transaction. */
const MAX_TRANSACTION_BYTES = 1232;
const SET_COMPUTE_UNIT_LIMIT = 2;
const SET_COMPUTE_UNIT_PRICE = 3;
/**
 * The most compute units an anchor may ask for (C4's S1 on #1558). A memo of about 100 bytes and
 * the two budget instructions use a few tens of thousands; Solana's own cap is 1,400,000.
 */
export const MAX_ANCHOR_COMPUTE_UNITS = 100_000n;
/**
 * The highest compute-unit price an anchor may pay, in micro-lamports per unit. With the limit
 * above, the priority fee is at most 100,000 lamports (0.0001 SOL) on top of the base fee. A price
 * needs a limit instruction, so the product is bounded (without one the default is 200,000 units
 * per instruction).
 */
export const MAX_ANCHOR_UNIT_PRICE = 1_000_000n;
/** The longest base64 of a transaction within the packet limit. */
const MAX_BASE64_CHARS = 4 * Math.ceil(MAX_TRANSACTION_BYTES / 3);
const MEMO = /^LRA1:([0-9]{8}):([1-9][0-9]{0,9}):[0-9a-f]{64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
/** A 32-byte seed, or a TypeError with a fixed message (never the key's characters, rule 10). */
const seedOf = (seed: unknown): Uint8Array => {
  if (!(seed instanceof Uint8Array) || seed.length !== 32)
    throw new TypeError("the seed is 32 bytes");
  return seed;
};
const littleEndian = (n: bigint, bytes: number): Uint8Array =>
  Uint8Array.from({ length: bytes }, (_, i) => Number((n >> BigInt(8 * i)) & 0xffn));

/** The memo of §5.1 when `memo` is one: a real date, a tree size of ADR-023 (a power of two from 16 to 2^20). */
const isAnchorMemo = (memo: string): boolean => {
  const m = MEMO.exec(memo);
  if (m === null) return false;
  const day = Number(m[1]);
  const y = Math.floor(day / 10000);
  const mo = Math.floor(day / 100) % 100;
  const d = day % 100;
  const t = new Date(Date.UTC(y, mo - 1, d));
  const real =
    y >= 1970 && t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
  const size = BigInt(m[2] ?? "0");
  const sized = size >= 16n && size <= 1n << 20n && (size & (size - 1n)) === 0n;
  return real && sized;
};

/** The compact-u16 of the wire format. */
const shortVec = (n: number): Uint8Array => {
  const out: number[] = [];
  let v = n;
  do {
    let b = v & 0x7f;
    v >>= 7;
    if (v > 0) b |= 0x80;
    out.push(b);
  } while (v > 0);
  return Uint8Array.from(out);
};

/** A strict reader: canonical compact-u16 only, never past the end. */
class Reader {
  at = 0;
  constructor(readonly b: Uint8Array) {}
  byte(): number | null {
    const x = this.b[this.at];
    if (x === undefined) return null;
    this.at++;
    return x;
  }
  bytes(n: number): Uint8Array | null {
    if (this.at + n > this.b.length) return null;
    const out = this.b.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
  shortVec(): number | null {
    let n = 0;
    for (let i = 0; i < 3; i++) {
      const x = this.byte();
      if (x === null) return null;
      // a trailing zero continuation byte, or a third byte above 3, is not canonical
      if (i > 0 && x === 0) return null;
      n |= (x & 0x7f) << (7 * i);
      if ((x & 0x80) === 0) return i === 2 && x > 3 ? null : n;
    }
    return null;
  }
}

export interface SolanaAnchorFields {
  /** A `finalized` blockhash, base58 of 32 bytes (ADR-023 §5.3 item 1). */
  readonly blockhash: string;
  /** The memo of §5.1. */
  readonly memo: string;
  readonly computeUnitLimit?: bigint;
  /** Micro-lamports per compute unit. */
  readonly computeUnitPrice?: bigint;
}

export interface SignedSolanaAnchor {
  /** The signed transaction, base64: what the attempt records before the send. */
  readonly transaction: string;
  /** Its signature, base58: the transaction id reconciliation reads. */
  readonly signature: string;
  readonly from: string;
}

/** The anchor address of a 32-byte ed25519 seed (the first half of a Solana secret key). */
export const solanaAnchorAddress = (seed: Uint8Array): string =>
  toBase58(ed25519.getPublicKey(seedOf(seed)));

/**
 * Builds and signs the anchor record (ADR-023 §5.1): a legacy transaction whose fee payer and only
 * signer is the seed's address, with the compute-unit limit and price when given, then the memo
 * with no account. Throws TypeError for fields out of form.
 */
export const signSolanaAnchor = (f: SolanaAnchorFields, seed: Uint8Array): SignedSolanaAnchor => {
  const key = seedOf(seed);
  if (typeof f !== "object" || (f as unknown) === null) throw new TypeError("no fields");
  const blockhash = typeof f.blockhash === "string" ? fromBase58(f.blockhash) : null;
  if (blockhash?.length !== 32) throw new TypeError("blockhash is base58 of 32 bytes");
  if (typeof f.memo !== "string" || !isAnchorMemo(f.memo))
    throw new TypeError("memo is not an anchor memo");
  const budget: Uint8Array[] = [];
  if (f.computeUnitLimit !== undefined) {
    if (
      typeof f.computeUnitLimit !== "bigint" ||
      f.computeUnitLimit < 1n ||
      f.computeUnitLimit > MAX_ANCHOR_COMPUTE_UNITS
    )
      throw new TypeError("computeUnitLimit is 1 to MAX_ANCHOR_COMPUTE_UNITS");
    budget.push(concat(Uint8Array.of(SET_COMPUTE_UNIT_LIMIT), littleEndian(f.computeUnitLimit, 4)));
  }
  if (f.computeUnitPrice !== undefined) {
    if (
      typeof f.computeUnitPrice !== "bigint" ||
      f.computeUnitPrice < 0n ||
      f.computeUnitPrice > MAX_ANCHOR_UNIT_PRICE
    )
      throw new TypeError("computeUnitPrice is 0 to MAX_ANCHOR_UNIT_PRICE");
    if (f.computeUnitLimit === undefined)
      throw new TypeError("a computeUnitPrice needs a computeUnitLimit");
    budget.push(concat(Uint8Array.of(SET_COMPUTE_UNIT_PRICE), littleEndian(f.computeUnitPrice, 8)));
  }
  const payer = ed25519.getPublicKey(key);
  const programs = [...(budget.length > 0 ? [COMPUTE_BUDGET_PROGRAM] : []), MEMO_PROGRAM];
  const keys = [payer, ...programs.map((p) => fromBase58(p) as Uint8Array)];
  const instruction = (program: string, data: Uint8Array) =>
    concat(
      Uint8Array.of(keys.length - programs.length + programs.indexOf(program)),
      shortVec(0),
      shortVec(data.length),
      data,
    );
  const instructions = [
    ...budget.map((d) => instruction(COMPUTE_BUDGET_PROGRAM, d)),
    instruction(MEMO_PROGRAM, ascii(f.memo)),
  ];
  const message = concat(
    Uint8Array.of(1, 0, programs.length),
    shortVec(keys.length),
    ...keys,
    blockhash,
    shortVec(instructions.length),
    ...instructions,
  );
  const signature = ed25519.sign(message, key);
  const tx = concat(shortVec(1), signature, message);
  return {
    transaction: Buffer.from(tx).toString("base64"),
    signature: toBase58(signature),
    from: toBase58(payer),
  };
};

/** A compute-unit limit (u32, little-endian after the kind byte) of 1 to MAX_ANCHOR_COMPUTE_UNITS. */
const unitsFit = (data: Uint8Array): boolean => {
  const units = new DataView(data.buffer, data.byteOffset + 1, 4).getUint32(0, true);
  return units >= 1 && BigInt(units) <= MAX_ANCHOR_COMPUTE_UNITS;
};

/** A compute-unit price (u64, little-endian after the kind byte) of at most MAX_ANCHOR_UNIT_PRICE. */
const priceFits = (data: Uint8Array): boolean =>
  new DataView(data.buffer, data.byteOffset + 1, 8).getBigUint64(0, true) <= MAX_ANCHOR_UNIT_PRICE;

/** The decoded transaction when it is a signed anchor record from `anchorAddress`, else `null`. */
const anchorTransaction = (
  base64: string,
  anchorAddress: string,
): { signature: Uint8Array } | null => {
  // the length first: the pattern and the decode never run on an over-long string (4c review, B1)
  if (typeof base64 !== "string" || base64.length === 0 || base64.length > MAX_BASE64_CHARS)
    return null;
  if (!BASE64.test(base64)) return null;
  if (typeof anchorAddress !== "string" || !isAddress(anchorAddress)) return null;
  const bytes = new Uint8Array(Buffer.from(base64, "base64"));
  if (bytes.length > MAX_TRANSACTION_BYTES) return null;
  // canonical base64 only: what is checked is exactly what is recorded and sent (S3)
  if (Buffer.from(bytes).toString("base64") !== base64) return null;
  const r = new Reader(bytes);
  if (r.shortVec() !== 1) return null;
  const signature = r.bytes(64);
  if (signature === null) return null;
  const messageStart = r.at;
  // a legacy message only: a version prefix (v0) could load accounts from a lookup table
  const [required, readonlySigned, readonlyUnsigned] = [r.byte(), r.byte(), r.byte()];
  if (required !== 1 || readonlySigned !== 0 || readonlyUnsigned === null) return null;
  const count = r.shortVec();
  if (count === null || count < 2 || count > 3 || readonlyUnsigned !== count - 1) return null;
  const keys: string[] = [];
  for (let i = 0; i < count; i++) {
    const k = r.bytes(32);
    if (k === null) return null;
    keys.push(toBase58(k));
  }
  if (keys[0] !== anchorAddress || new Set(keys).size !== count) return null;
  if (!keys.slice(1).every((k) => k === MEMO_PROGRAM || k === COMPUTE_BUDGET_PROGRAM)) return null;
  if (r.bytes(32) === null) return null; // the blockhash: its age is the reconciliation's matter
  const n = r.shortVec();
  if (n === null || n < 1 || n > 3) return null;
  const used = new Set<string>();
  const seen = new Set<number>();
  let memos = 0;
  for (let i = 0; i < n; i++) {
    const index = r.byte();
    const accountCount = r.shortVec();
    const accounts = accountCount === null ? null : r.bytes(accountCount);
    const length = r.shortVec();
    const data = length === null ? null : r.bytes(length);
    if (index === null || accounts === null || data === null) return null;
    // a program of the message, never the payer; the memo and the budget take no account
    if (index === 0 || index >= count || accounts.length !== 0) return null;
    const program = keys[index] as string;
    used.add(program);
    if (program === MEMO_PROGRAM) {
      memos++;
      if (!isAnchorMemo(String.fromCharCode(...data))) return null;
      continue;
    }
    // ComputeBudget: one limit (u32) and one price (u64) at most, nothing else
    const kind = data[0];
    const fits =
      (kind === SET_COMPUTE_UNIT_LIMIT && data.length === 5 && unitsFit(data)) ||
      (kind === SET_COMPUTE_UNIT_PRICE && data.length === 9 && priceFits(data));
    if (!fits || seen.has(kind)) return null;
    seen.add(kind);
  }
  if (memos !== 1 || r.at !== bytes.length || used.size !== count - 1) return null;
  // a price only with a limit: the priority fee is price × limit, bounded only when both are
  if (seen.has(SET_COMPUTE_UNIT_PRICE) && !seen.has(SET_COMPUTE_UNIT_LIMIT)) return null;
  const message = bytes.subarray(messageStart);
  const payer = fromBase58(anchorAddress) as Uint8Array;
  let valid: boolean;
  try {
    valid = ed25519.verify(signature, message, payer, { zip215: false });
  } catch {
    return null;
  }
  return valid ? { signature } : null;
};

/**
 * `true` only for a signed anchor record of §5.1 from `anchorAddress`: a legacy transaction in
 * canonical form whose fee payer and only signer is that address, with exactly one Memo v2
 * instruction holding the anchor memo and no account, at most one compute-unit limit (up to
 * MAX_ANCHOR_COMPUTE_UNITS) and one compute-unit price (up to MAX_ANCHOR_UNIT_PRICE, and only with a
 * limit), no other program or account, and a valid signature. A transfer is refused.
 */
export const isSolanaAnchorTransaction = (base64: string, anchorAddress: string): boolean =>
  anchorTransaction(base64, anchorAddress) !== null;

/** The signature (base58) of an anchor transaction from `anchorAddress`, or `null`. */
export const solanaAnchorSignature = (base64: string, anchorAddress: string): string | null => {
  const tx = anchorTransaction(base64, anchorAddress);
  return tx === null ? null : toBase58(tx.signature);
};

// ---- the port's calls ----

const call = (method: string, params: unknown[]): ChainCall =>
  Object.freeze({ method, params: Object.freeze(params) });

/** A plain object with exactly these own keys, each a data property; their values, or `null`. */
const plain = (value: unknown, keys: readonly string[]): Record<string, unknown> | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || !keys.every((k) => own.includes(k))) return null;
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(value, k);
    if (d === undefined || !("value" in d)) return null;
    out[k] = d.value as unknown;
  }
  return out;
};
const finalized = (x: unknown): boolean => plain(x, ["commitment"])?.commitment === "finalized";
const FINALIZED = (): Readonly<{ commitment: "finalized" }> =>
  Object.freeze({ commitment: "finalized" });

/**
 * The call the port may send to a Solana source for the anchor wallet `anchorAddress`, rebuilt
 * from the checked primitives, or `null` (default deny, ADR-023 §5.3). The send carries only an
 * anchor transaction from that address, with preflight on and no resend by the node.
 */
export const checkedSolanaSendCall = (
  anchorAddress: string,
  given: ChainCall,
): ChainCall | null => {
  // Hostile input (a throwing getter, a Proxy, no call) is refused, never thrown (4c review, B2).
  try {
    return checkedCall(anchorAddress, given);
  } catch {
    return null;
  }
};

const checkedCall = (anchorAddress: string, given: ChainCall): ChainCall | null => {
  if (typeof anchorAddress !== "string" || !isAddress(anchorAddress)) return null;
  const g: unknown = given;
  if (typeof g !== "object" || g === null) return null;
  const method: unknown = given.method;
  const raw: unknown = given.params;
  // a plain array of at most 2 items (no call takes more), checked before it is copied
  if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) return null;
  if ((raw as unknown[]).length > 2) return null;
  const params = Array.from(raw as unknown[]);
  const [first, second] = params;
  switch (method) {
    case "getLatestBlockhash":
    case "getBlockHeight":
      return params.length === 1 && finalized(first) ? call(method, [FINALIZED()]) : null;
    case "getBalance":
      return params.length === 2 && first === anchorAddress && finalized(second)
        ? call(method, [anchorAddress, FINALIZED()])
        : null;
    case "sendTransaction": {
      const config = plain(second, ["encoding", "skipPreflight", "maxRetries"]);
      if (params.length !== 2 || typeof first !== "string" || config === null) return null;
      if (config.encoding !== "base64" || config.skipPreflight !== false || config.maxRetries !== 0)
        return null;
      return isSolanaAnchorTransaction(first, anchorAddress)
        ? call(method, [
            first,
            Object.freeze({ encoding: "base64", skipPreflight: false, maxRetries: 0 }),
          ])
        : null;
    }
    default:
      return null;
  }
};

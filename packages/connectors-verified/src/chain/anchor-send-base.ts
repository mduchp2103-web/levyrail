// The write port `anchor_send` on Base (ADR-023 §5.1, §5.3): the anchor record as an EIP-1559
// transaction from the anchor address to itself, built and signed locally, and the guard that the
// port runs on every call before it leaves. The port sends the anchor wallet's own records and
// nothing else: a raw transaction is decoded and its signer recovered, and anything that is not an
// anchor record of §5.1 from the configured address to itself, on the configured chain, is
// refused. Pure: no network, no clock, no database; the worker supplies the transport (the
// bounded-http limits and origin rules of ADR-019 §2.7) and records the attempt before it sends.
// Fees: the port refuses a tip above the fee cap (no valid EIP-1559 transaction has one) but does
// not bound the fees or the gas limit themselves; the worker's spending cap of §5.3 item 6 does.
// The anchor address is the lower-case `0x` form (`baseAnchorAddress`); any other form is refused.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import type { ChainCall } from "./port.js";

export const ANCHOR_SEND_PORT = "anchor_send";

/** What the port may send on Base, and nothing else (ADR-023 §5.3). */
export const ANCHOR_SEND_EVM_METHODS = [
  "eth_chainId",
  "eth_getTransactionCount",
  "eth_getBalance",
  "eth_feeHistory",
  "eth_estimateGas",
  "eth_sendRawTransaction",
] as const;

/** The EVM networks anchoring may use (ADR-023 §5.1), with their EIP-155 chain ids. */
export const ANCHOR_EVM_CHAIN_IDS: Readonly<Record<string, bigint>> = Object.freeze({
  "eip155:8453": 8453n,
  "eip155:84532": 84532n,
});

const RECORD_TAG = [0x4c, 0x52, 0x41, 0x31]; // "LRA1"
const RECORD_BYTES = 44;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const QUANTITY = /^0x(0|[1-9a-f][0-9a-f]{0,63})$/;
const DATA = /^0x([0-9a-f]{2})*$/;
const N = secp256k1.Point.CURVE().n;
const MAX_UINT256 = (1n << 256n) - 1n;
/**
 * A signed anchor record is about 150 bytes, and under 400 even with every amount at 32 bytes. A
 * longer raw transaction is refused before it is decoded, which also bounds the decoder's nesting.
 */
const MAX_RAW_BYTES = 512;
/**
 * The most gas an anchor may buy. A self-send with 44 bytes of calldata uses about 21 704; the
 * port refuses more, so a worker bug cannot spend more than this times `maxFeePerGas`.
 */
export const MAX_ANCHOR_GAS = 100_000n;
/** The tree sizes of ADR-023 (0122 and the SDKs): a power of two from 16 to 2^20. */
const MIN_TREE_SIZE = 16;
const MAX_TREE_SIZE = 1 << 20;

// ---- bytes and RLP (strict: canonical forms only, nothing left over) ----

const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string): Uint8Array => {
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
};
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
/** A non-negative integer as minimal big-endian bytes; 0 is empty (RLP's form of a quantity). */
const uint = (n: bigint): Uint8Array => {
  if (n < 0n) throw new RangeError("negative");
  if (n === 0n) return new Uint8Array(0);
  const h = n.toString(16);
  return fromHex(h.length % 2 === 0 ? h : `0${h}`);
};
const toUint = (b: Uint8Array): bigint => (b.length === 0 ? 0n : BigInt(`0x${hex(b)}`));

type Rlp = Uint8Array | readonly Rlp[];
const lengthPrefix = (len: number, short: number): Uint8Array =>
  len < 56
    ? Uint8Array.of(short + len)
    : concat(Uint8Array.of(short + 55 + uint(BigInt(len)).length), uint(BigInt(len)));
const rlp = (item: Rlp): Uint8Array => {
  if (item instanceof Uint8Array)
    return item.length === 1 && (item[0] ?? 0) < 0x80
      ? item
      : concat(lengthPrefix(item.length, 0x80), item);
  const body = concat(...item.map(rlp));
  return concat(lengthPrefix(body.length, 0xc0), body);
};

/** One RLP item at `at`, canonical only, or `null`. */
const decodeAt = (b: Uint8Array, at: number): { item: Rlp; end: number } | null => {
  const first = b[at];
  if (first === undefined) return null;
  if (first < 0x80) return { item: b.subarray(at, at + 1), end: at + 1 };
  const list = first >= 0xc0;
  const short = list ? 0xc0 : 0x80;
  let len: number;
  let start: number;
  if (first - short < 56) {
    len = first - short;
    start = at + 1;
  } else {
    const n = first - short - 55;
    const lenBytes = b.subarray(at + 1, at + 1 + n);
    // no leading zero, and a long form only for 56 bytes or more
    if (lenBytes.length !== n || lenBytes[0] === 0) return null;
    const big = toUint(lenBytes);
    if (big < 56n || big > BigInt(b.length)) return null;
    len = Number(big);
    start = at + 1 + n;
  }
  const end = start + len;
  if (end > b.length) return null;
  if (!list) {
    // a single byte below 0x80 is its own encoding
    if (len === 1 && (b[start] ?? 0) < 0x80) return null;
    return { item: b.subarray(start, end), end };
  }
  const items: Rlp[] = [];
  let p = start;
  while (p < end) {
    const d = decodeAt(b, p);
    if (d === null || d.end > end) return null;
    items.push(d.item);
    p = d.end;
  }
  return { item: items, end };
};
const decode = (b: Uint8Array): Rlp | null => {
  const d = decodeAt(b, 0);
  return d !== null && d.end === b.length ? d.item : null;
};
/** A quantity: at most 32 bytes, no leading zero. */
const quantity = (x: Rlp | undefined): bigint | null =>
  x instanceof Uint8Array && x.length <= 32 && x[0] !== 0 ? toUint(x) : null;

// ---- the record ----

/** The 44 bytes of §5.1 when `data` is one: "LRA1", a real date, a tree size of ADR-023. */
const isAnchorRecord = (data: Uint8Array): boolean => {
  if (data.length !== RECORD_BYTES || RECORD_TAG.some((t, i) => data[i] !== t)) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const day = view.getUint32(4);
  const size = view.getUint32(8);
  const y = Math.floor(day / 10000);
  const m = Math.floor(day / 100) % 100;
  const d = day % 100;
  const t = new Date(Date.UTC(y, m - 1, d));
  const real =
    y >= 1970 &&
    y <= 9999 &&
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === m - 1 &&
    t.getUTCDate() === d;
  const sized = size >= MIN_TREE_SIZE && size <= MAX_TREE_SIZE && (size & (size - 1)) === 0;
  return real && sized;
};

// ---- keys, building, guarding ----

const addressOfPublicKey = (uncompressed: Uint8Array): string =>
  `0x${hex(keccak_256(uncompressed.subarray(1)).subarray(12))}`;

/** The anchor address of a 32-byte private key, lower case; throws for a key out of range. */
export const baseAnchorAddress = (privateKey: Uint8Array): string =>
  addressOfPublicKey(secp256k1.getPublicKey(privateKey, false));

/** An anchor address in EIP-55 mixed case, as a provider's API names an account; throws for a non-address. */
export const checksumAddress = (address: string): string => {
  if (typeof address !== "string" || !ADDRESS.test(address))
    throw new TypeError("not an anchor address");
  const h = hex(keccak_256(new TextEncoder().encode(address.slice(2))));
  return `0x${Array.from(address.slice(2), (c, i) => (parseInt(h[i] ?? "0", 16) >= 8 ? c.toUpperCase() : c)).join("")}`;
};

export interface BaseAnchorFields {
  /** CAIP-2: `eip155:8453` or `eip155:84532`. */
  readonly network: string;
  readonly nonce: bigint;
  readonly maxPriorityFeePerGas: bigint;
  readonly maxFeePerGas: bigint;
  readonly gasLimit: bigint;
  /** The 44-byte record of §5.1, as `0x` hex. */
  readonly data: string;
}

export interface SignedBaseAnchor {
  /** The signed transaction, `0x` hex: what the attempt records before the send. */
  readonly raw: string;
  /** Its hash, `0x` hex: how reconciliation reads it. */
  readonly hash: string;
  readonly from: string;
}

const unsignedFields = (chainId: bigint, f: BaseAnchorFields, to: Uint8Array): Rlp[] => [
  uint(chainId),
  uint(f.nonce),
  uint(f.maxPriorityFeePerGas),
  uint(f.maxFeePerGas),
  uint(f.gasLimit),
  to,
  uint(0n),
  fromHex(f.data.slice(2)),
  [],
];

/**
 * Builds and signs the anchor record as an EIP-1559 transaction of value 0 from the key's address
 * to itself (ADR-023 §5.1). Throws TypeError for fields out of form: a network that is not an
 * anchoring one, an amount that is not a uint256, a gas limit above
 * MAX_ANCHOR_GAS, or data that is not an anchor record.
 */
export const signBaseAnchor = (f: BaseAnchorFields, privateKey: Uint8Array): SignedBaseAnchor => {
  const from = baseAnchorAddress(privateKey);
  const fields = anchorFields(f, from);
  const digest = keccak_256(concat(Uint8Array.of(2), rlp(fields)));
  // the digest is already Keccak-256: never hashed again
  const sig = secp256k1.sign(digest, privateKey, { lowS: true, prehash: false });
  return assembled(fields, from, BigInt(sig.recovery), sig.r, sig.s);
};

const assembled = (
  fields: Rlp[],
  from: string,
  y: bigint,
  r: bigint,
  s: bigint,
): SignedBaseAnchor => {
  const raw = concat(Uint8Array.of(2), rlp([...fields, uint(y), uint(r), uint(s)]));
  return { raw: `0x${hex(raw)}`, hash: `0x${hex(keccak_256(raw))}`, from };
};

/** The nine unsigned fields of `f` from `from` to itself, checked as `signBaseAnchor` documents. */
const anchorFields = (f: BaseAnchorFields, from: string): Rlp[] => {
  if (typeof from !== "string" || !ADDRESS.test(from)) throw new TypeError("not an anchor address");
  const chainId = ANCHOR_EVM_CHAIN_IDS[f.network];
  if (chainId === undefined || !Object.hasOwn(ANCHOR_EVM_CHAIN_IDS, f.network))
    throw new TypeError("not an anchoring EVM network");
  for (const v of [f.nonce, f.maxPriorityFeePerGas, f.maxFeePerGas, f.gasLimit])
    if (typeof v !== "bigint" || v < 0n || v > MAX_UINT256) throw new TypeError("not a uint256");
  if (f.nonce >= 1n << 64n) throw new TypeError("a nonce is below 2^64");
  if (f.maxPriorityFeePerGas > f.maxFeePerGas) throw new TypeError("the tip is above the fee cap");
  if (f.gasLimit > MAX_ANCHOR_GAS) throw new TypeError("the gas limit is above MAX_ANCHOR_GAS");
  if (typeof f.data !== "string" || !DATA.test(f.data) || !isAnchorRecord(fromHex(f.data.slice(2))))
    throw new TypeError("data is not an anchor record");
  return unsignedFields(chainId, f, fromHex(from.slice(2)));
};

/**
 * The unsigned anchor transaction of `f` from `from` to itself, `0x02 ‖ rlp(fields)` as `0x` hex:
 * what a remote signer is asked to sign (ADR-023a §3). Throws TypeError as `signBaseAnchor`.
 */
export const unsignedBaseAnchor = (f: BaseAnchorFields, from: string): string =>
  `0x${hex(concat(Uint8Array.of(2), rlp(anchorFields(f, from))))}`;

/**
 * The signed anchor transaction of `f` from `from`, rebuilt from these fields and only the
 * signature of `signed`, a remote signer's answer (ADR-023a §3); or `null` unless `signed` is a
 * type-2 transaction in canonical form, with nothing after it, whose nine unsigned fields are
 * byte for byte these. A high s is brought to the low half (the same signature, y flipped). The
 * caller still runs `isBaseAnchorTransaction`, which recovers the signer.
 */
export const baseAnchorWithSignatureOf = (
  f: BaseAnchorFields,
  from: string,
  signed: string,
): SignedBaseAnchor | null => {
  const fields = anchorFields(f, from);
  if (typeof signed !== "string" || !DATA.test(signed) || signed.length > 2 + 2 * MAX_RAW_BYTES) return null; // prettier-ignore
  const bytes = fromHex(signed.slice(2));
  if (bytes[0] !== 2) return null;
  const tx = decode(bytes.subarray(1));
  if (tx === null || tx instanceof Uint8Array || tx.length !== 12) return null;
  if (hex(rlp(tx.slice(0, 9))) !== hex(rlp(fields))) return null;
  const [y, r, s] = tx.slice(9).map(quantity);
  if (y === null || y === undefined || r === null || r === undefined || s === null || s === undefined) return null; // prettier-ignore
  if ((y !== 0n && y !== 1n) || r < 1n || r >= N || s < 1n || s >= N) return null;
  return s > N >> 1n ? assembled(fields, from, 1n - y, r, N - s) : assembled(fields, from, y, r, s);
};

/** The transaction hash of signed bytes (`0x` hex): Keccak-256 of the bytes, `0x` hex. */
export const baseTransactionHash = (raw: string): string => {
  if (typeof raw !== "string" || !DATA.test(raw)) throw new TypeError("not 0x hex");
  return `0x${hex(keccak_256(fromHex(raw.slice(2))))}`;
};

/**
 * `true` only for a signed anchor record of §5.1 on `network`, sent by `anchorAddress` to itself:
 * an EIP-1559 transaction in canonical form, value 0, the 44-byte record as data, no access list,
 * a low-s signature whose recovered signer is the anchor address. A transfer, a call, a contract
 * creation, another chain or another signer is refused.
 */
export const isBaseAnchorTransaction = (
  raw: string,
  network: string,
  anchorAddress: string,
): boolean => {
  const chainId = Object.hasOwn(ANCHOR_EVM_CHAIN_IDS, network)
    ? ANCHOR_EVM_CHAIN_IDS[network]
    : undefined;
  if (chainId === undefined || typeof raw !== "string" || !DATA.test(raw)) return false;
  if (typeof anchorAddress !== "string" || !ADDRESS.test(anchorAddress)) return false;
  if (raw.length > 2 + 2 * MAX_RAW_BYTES) return false;
  const bytes = fromHex(raw.slice(2));
  if (bytes[0] !== 2) return false;
  const tx = decode(bytes.subarray(1));
  if (tx === null || tx instanceof Uint8Array || tx.length !== 12) return false;
  const [id, nonce, tip, cap, gas, to, value, data, access, parity, r, s] = tx;
  const amounts = [id, nonce, tip, cap, gas, value, parity, r, s].map(quantity);
  if (amounts.some((x) => x === null)) return false;
  const [cid, n, tipFee, capFee, gasLimit, v, y, rr, ss] = amounts as bigint[];
  if (cid !== chainId || (n ?? 0n) >= 1n << 64n || v !== 0n) return false;
  if ((tipFee ?? 0n) > (capFee ?? 0n) || (gasLimit ?? 0n) > MAX_ANCHOR_GAS) return false;
  if (!(to instanceof Uint8Array) || hex(to) !== anchorAddress.slice(2)) return false;
  if (!(data instanceof Uint8Array) || !isAnchorRecord(data)) return false;
  if (access instanceof Uint8Array || access === undefined || access.length !== 0) return false;
  if ((y !== 0n && y !== 1n) || rr === undefined || ss === undefined) return false;
  if (rr < 1n || rr >= N || ss < 1n || ss > N >> 1n) return false;
  const digest = keccak_256(concat(Uint8Array.of(2), rlp(tx.slice(0, 9))));
  let signer: string;
  try {
    // the digest is already Keccak-256: the signature's own method never hashes it again. The
    // standalone method the deprecation names is not on @noble/curves 1.9.7's secp256k1 export.
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const pub = new secp256k1.Signature(rr, ss).addRecoveryBit(Number(y)).recoverPublicKey(digest);
    signer = addressOfPublicKey(pub.toBytes(false));
  } catch {
    return false;
  }
  return signer === anchorAddress;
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
/** A plain array of at most 3 items (no call takes more), copied; or `null`. */
const plainArray = (value: unknown): unknown[] | null =>
  Array.isArray(value) &&
  Object.getPrototypeOf(value) === Array.prototype &&
  (value as unknown[]).length <= 3
    ? Array.from(value as unknown[])
    : null;

/** At most this many blocks of fee history, and percentiles from 0 to 100. */
const MAX_FEE_BLOCKS = 1024n;

/**
 * The call the port may send to a Base source for the anchor wallet `anchorAddress` on `network`,
 * rebuilt from the checked primitives, or `null` (default deny, ADR-023 §5.3). Reads name only the
 * anchor address; the estimate and the send carry only an anchor record from it to itself.
 */
export const checkedBaseSendCall = (
  network: string,
  anchorAddress: string,
  given: ChainCall,
): ChainCall | null => {
  // Hostile input (a throwing getter, a Proxy) is refused, never thrown (4c review, B2).
  try {
    return checkedCall(network, anchorAddress, given);
  } catch {
    return null;
  }
};

const checkedCall = (
  network: string,
  anchorAddress: string,
  given: ChainCall,
): ChainCall | null => {
  if (typeof network !== "string" || !Object.hasOwn(ANCHOR_EVM_CHAIN_IDS, network)) return null;
  if (typeof anchorAddress !== "string" || !ADDRESS.test(anchorAddress)) return null;
  // A caller outside the type checker may pass anything: refuse, never throw.
  const g: unknown = given;
  if (typeof g !== "object" || g === null) return null;
  const method: unknown = given.method;
  const params = plainArray(given.params);
  if (params === null) return null;
  const [first, second, third] = params;
  switch (method) {
    case "eth_chainId":
      return params.length === 0 ? call(method, []) : null;
    case "eth_getTransactionCount":
      // the nonce at finalized only, never `pending` (item 7)
      return params.length === 2 && first === anchorAddress && second === "finalized"
        ? call(method, [anchorAddress, "finalized"])
        : null;
    case "eth_getBalance":
      return params.length === 2 && first === anchorAddress && second === "latest"
        ? call(method, [anchorAddress, "latest"])
        : null;
    case "eth_feeHistory": {
      const pct = plainArray(third);
      if (params.length !== 3 || typeof first !== "string" || !QUANTITY.test(first)) return null;
      const blocks = BigInt(first);
      if (blocks < 1n || blocks > MAX_FEE_BLOCKS || second !== "latest" || pct === null)
        return null;
      if (
        pct.length > 10 ||
        !pct.every((p) => Number.isInteger(p) && (p as number) >= 0 && (p as number) <= 100) ||
        !pct.every((p, i) => i === 0 || (p as number) >= (pct[i - 1] as number))
      )
        return null;
      return call(method, [first, "latest", Object.freeze(pct)]);
    }
    case "eth_estimateGas": {
      const tx = plain(first, ["from", "to", "value", "data"]);
      if (params.length !== 1 || tx === null) return null;
      const { from, to, value, data } = tx;
      if (from !== anchorAddress || to !== anchorAddress || value !== "0x0") return null;
      if (typeof data !== "string" || !DATA.test(data) || !isAnchorRecord(fromHex(data.slice(2))))
        return null;
      return call(method, [
        Object.freeze({ from: anchorAddress, to: anchorAddress, value: "0x0", data }),
      ]);
    }
    case "eth_sendRawTransaction":
      return params.length === 1 &&
        typeof first === "string" &&
        isBaseAnchorTransaction(first, network, anchorAddress)
        ? call(method, [first])
        : null;
    default:
      return null;
  }
};

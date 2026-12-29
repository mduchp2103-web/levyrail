// Off-line verification of one Levyrail receipt signature (ADR-018 §6): a compact JWS checked with
// Web Crypto Ed25519 against a JWKS the caller holds. No network, no new dependency. The steps run in
// the order of ADR-018 §6, and each failure gives one result, never an exception.
import { rfc3339Ms } from "../anchor/onchain.js";
import { canonicalBytes } from "./canonicalize.js";
import { checkSignedReceiptPayload, type SignedReceiptPayload } from "./payload.js";

/** The production API origin: the issuer a verifier expects unless told otherwise (ADR-018 §6). */
export const LEVYRAIL_ISSUER = "https://api.levyrail.com";

/** The result for one JWS (ADR-018 §6 "Results"). */
export type SignatureResult =
  | "valid"
  | "valid_key_retired"
  | "key_revoked"
  | "unknown_kid"
  | "invalid_signature"
  | "malformed"
  | "wrong_issuer";

export interface SignatureVerdict {
  readonly result: SignatureResult;
  /** The header's `kid`, once the header is readable. */
  readonly kid: string | null;
  /** The signed payload: only for `valid` and `valid_key_retired`. */
  readonly payload?: SignedReceiptPayload;
  /** For `key_revoked` and `wrong_issuer`: what the JWS says, which no UI may show as signed. */
  readonly untrusted_payload?: SignedReceiptPayload;
}

export interface VerifyOptions {
  /** The issuer to trust; both the JWKS's `issuer` and the payload's `iss` must equal it. */
  readonly expectedIssuer?: string;
}

const TYP = "levyrail-receipt+jws";
const KID = /^lr-[0-9]{4}(0[1-9]|1[0-2])-[0-9a-f]{8}$/;
/** The contract's cap (`CompactJws`): a 16 KiB payload and its header and signature in base64url. */
const MAX_JWS = 22029;
const B64URL = /^[A-Za-z0-9_-]*$/;
/** Bytes on a plain ArrayBuffer, as Web Crypto takes them. */
type Bytes = Uint8Array<ArrayBuffer>;

/** Canonical base64url without padding (RFC 7515 §2), or `null`: no other character, no padding,
 * and no non-zero trailing bits, so every byte string has exactly one accepted spelling. */
const fromBase64url = (s: string): Bytes | null => {
  if (!B64URL.test(s) || s.length % 4 === 1) return null;
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  const out = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return toBase64url(out) === s ? out : null;
};
const toBase64url = (b: Uint8Array): string => {
  // In chunks: one spread of a large array can exceed an engine's argument limit.
  let bin = "";
  for (let i = 0; i < b.length; i += 0x2000)
    bin += String.fromCharCode(...b.subarray(i, i + 0x2000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const littleEndian = (b: Uint8Array): bigint =>
  b.reduceRight((n, byte) => (n << 8n) | BigInt(byte), 0n);
const P = 2n ** 255n - 19n;
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
/** A canonical point encoding (RFC 8032 §5.1.3): y below p, and no sign bit where x is 0, which
 * is the case for y = 1 and y = p - 1 only. */
const canonicalPoint = (b: Uint8Array): boolean => {
  const n = littleEndian(b);
  const y = n & ((1n << 255n) - 1n);
  const sign = n >> 255n;
  return y < P && !(sign === 1n && (y === 1n || y === P - 1n));
};
const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
/** The eight points of small order, in their canonical encodings (the others are refused above). A
 * key among them verifies forged signatures on some engines and not on others, so it is absent. */
const SMALL_ORDER = new Set([
  "0100000000000000000000000000000000000000000000000000000000000000",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
]);

type KeyStatus = "active" | "retired" | "revoked";
interface UsableKey {
  readonly key: CryptoKey;
  readonly status: KeyStatus;
}

/** The key's status, from the timestamps as well (ADR-018 §5): a time set wins over the label, and
 * a status this library does not know counts as revoked (ADR-018 §6 "Keys"). */
const statusOf = (k: Record<string, unknown>): KeyStatus => {
  const revoked = k["revoked_at"] !== null && k["revoked_at"] !== undefined;
  const retired = k["retired_at"] !== null && k["retired_at"] !== undefined;
  if (revoked || (k["status"] !== "active" && k["status"] !== "retired")) return "revoked";
  return retired || k["status"] === "retired" ? "retired" : "active";
};

/** How far the reader's clock may be behind the issuer's: a new key signs from its first second. */
const CLOCK_SKEW_MS = 300_000;
/** False while a key is only announced (ADR-018a §2.6): nothing signed with it is Levyrail's before
 * its `activated_at`. By the reader's clock, never by a time in the payload, which whoever signed
 * chose. A set that names no time is taken as it is; a time out of form is never reached. */
const activated = (k: Record<string, unknown>): boolean => {
  const at = k["activated_at"];
  if (at === null || at === undefined) return true;
  const ms = rfc3339Ms(at);
  return ms !== null && Date.now() + CLOCK_SKEW_MS >= ms;
};

/** The listed key with this `kid`, if it is active by now (or revoked) and has exactly the Ed25519 shape of ADR-018 §5; any other
 * shape is treated as absent, never tried. */
const findKey = async (jwks: unknown, kid: string): Promise<UsableKey | null> => {
  const keys = (jwks as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) return null;
  const matches = keys.filter((k: unknown) => (k as { kid?: unknown } | null)?.kid === kid);
  if (matches.length !== 1) return null;
  const k = matches[0] as Record<string, unknown>;
  if (k["kty"] !== "OKP" || k["crv"] !== "Ed25519" || k["alg"] !== "EdDSA") return null;
  // A public signing key, as published: no private member, and no other use named for it.
  if ("d" in k || ("use" in k && k["use"] !== "sig")) return null;
  const ops = k["key_ops"];
  if ("key_ops" in k && !(Array.isArray(ops) && ops.length === 1 && ops[0] === "verify"))
    return null;
  const status = statusOf(k);
  // A revoked key stays `key_revoked`, one revoked before its time too: that says more.
  if (status !== "revoked" && !activated(k)) return null;
  // 43 characters before decoding, so an oversized `x` costs nothing.
  if (typeof k["x"] !== "string" || k["x"].length !== 43) return null;
  const x = fromBase64url(k["x"]);
  if (x === null || x.length !== 32 || !canonicalPoint(x) || SMALL_ORDER.has(hex(x))) return null;
  const crypto = subtle(); // no Web Crypto: an error, not a property of the key
  let key: CryptoKey;
  try {
    key = await crypto.importKey("raw", x, { name: "Ed25519" }, false, ["verify"]);
  } catch (e) {
    // An engine that checks the point refuses an off-curve `x`: the key is not usable. Ed25519
    // missing from the engine is not a property of the key, so it stays an error.
    if (e instanceof Error && e.name === "NotSupportedError") throw e;
    return null;
  }
  return { key, status };
};

const subtle = (): SubtleCrypto => {
  const s = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (s === undefined) throw new Error("Web Crypto is not available");
  return s;
};

/** Ed25519 over the received bytes, RFC 8032 strict: `S` < `L` and a canonical `R`. */
const ed25519 = async (key: CryptoKey, signature: Bytes, data: Bytes) => {
  if (signature.length !== 64) return false;
  if (!canonicalPoint(signature.subarray(0, 32))) return false;
  if (littleEndian(signature.subarray(32)) >= L) return false;
  try {
    return await subtle().verify({ name: "Ed25519" }, key, signature, data);
  } catch {
    return false;
  }
};

// `ignoreBOM`: a byte order mark stays in the text, so it fails the byte and JSON checks below
// instead of being dropped silently.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** What a schema's checker answers: the payload, or not this schema's form. */
export type CheckedPayload<T> = { readonly ok: true; readonly payload: T } | { readonly ok: false };

/** One kind of signed payload: its header `typ`, its checker, and a check of the caller's id. */
export interface SignedKind<T extends { readonly iss: string }> {
  readonly typ: string;
  readonly check: (value: unknown) => CheckedPayload<T>;
  /** False when the payload is another object than the one the caller asked about. */
  readonly sameObject?: (payload: T) => boolean;
  /** Every payload byte must be ASCII (ADR-032 §3.6). */
  readonly asciiOnly?: boolean;
  /** The longest JWS: a 16 KiB payload with this kind's header and the signature, in base64url. */
  readonly maxJws: number;
}

export interface KindVerdict<T> {
  readonly result: SignatureResult;
  readonly kid: string | null;
  readonly payload?: T;
  readonly untrusted_payload?: T;
}

/**
 * The steps of ADR-018 §6 for one kind of payload: parse the compact form and the exact header
 * (whose `typ` names the kind, so the two kinds never cross), find the `kid`, check the Ed25519
 * signature, parse the payload and require it to be in RFC 8785 form and of the kind's schema,
 * check the issuer, apply the key's status.
 */
export const verifyCompact = async <T extends { readonly iss: string }>(
  jws: string,
  jwks: unknown,
  expectedIssuer: string,
  kind: SignedKind<T>,
): Promise<KindVerdict<T>> => {
  const malformed = (kid: string | null = null): KindVerdict<T> => ({ result: "malformed", kid });
  if (typeof jws !== "string" || jws.length > kind.maxJws) return malformed();
  const parts = jws.split(".");
  if (parts.length !== 3) return malformed();
  const [h, p, s] = parts as [string, string, string];
  const headerBytes = fromBase64url(h);
  const payloadBytes = fromBase64url(p);
  const signature = fromBase64url(s);
  if (headerBytes === null || payloadBytes === null || signature === null) return malformed();

  // The header is exactly the RFC 8785 form of {alg, kid, typ}: no `crit`, `b64`, `jku` or other.
  let header: unknown;
  try {
    header = JSON.parse(utf8.decode(headerBytes));
  } catch {
    return malformed();
  }
  const kid = (header as { kid?: unknown } | null)?.kid;
  if (typeof kid !== "string" || !KID.test(kid)) return malformed();
  if (!sameBytes(headerBytes, canonicalBytes({ alg: "EdDSA", kid, typ: kind.typ })))
    return malformed(kid);

  const key = await findKey(jwks, kid);
  if (key === null) return { result: "unknown_kid", kid };

  const signed = new TextEncoder().encode(`${h}.${p}`);
  if (!(await ed25519(key.key, signature, signed))) return { result: "invalid_signature", kid };

  if (kind.asciiOnly === true && payloadBytes.some((b) => b > 0x7f)) return malformed(kid);
  // Equal content in another form is `malformed`: Levyrail never signs bytes that are not RFC 8785
  // (ADR-018 §6, C4 (b)). This also refuses a duplicate key, which JSON.parse would merge.
  let value: unknown;
  try {
    value = JSON.parse(utf8.decode(payloadBytes));
  } catch {
    return malformed(kid);
  }
  const checked = kind.check(value);
  if (!checked.ok || !sameBytes(payloadBytes, canonicalBytes(value))) return malformed(kid);
  const payload = checked.payload;
  if (kind.sameObject !== undefined && !kind.sameObject(payload)) return malformed(kid);

  const issuer = (jwks as { issuer?: unknown }).issuer;
  if (payload.iss !== expectedIssuer || issuer !== expectedIssuer)
    return { result: "wrong_issuer", kid, untrusted_payload: payload };

  if (key.status === "active") return { result: "valid", kid, payload };
  if (key.status === "retired") return { result: "valid_key_retired", kid, payload };
  return { result: "key_revoked", kid, untrusted_payload: payload };
};

const ACTION_KIND: SignedKind<SignedReceiptPayload> = {
  typ: TYP,
  maxJws: MAX_JWS,
  check: (value) => {
    const c = checkSignedReceiptPayload(value);
    return c.ok ? { ok: true, payload: c.payload } : { ok: false };
  },
};

/**
 * Verifies one compact JWS of a Levyrail receipt (ADR-018 §6) with a saved JWKS, off-line. The
 * steps: parse the compact form and the exact header, find the `kid`, check the Ed25519 signature,
 * parse the payload and require it to be in RFC 8785 form, check the issuer, apply the key's status.
 * A verification receipt (`levyrail-verification+jws`) is `malformed` here: it has its own entry
 * point, `verifyVerificationReceipt` (ADR-032 §3.6).
 */
export const verifyReceipt = async (
  jws: string,
  jwks: unknown,
  options?: VerifyOptions | null,
): Promise<SignatureVerdict> =>
  verifyCompact(jws, jwks, options?.expectedIssuer ?? LEVYRAIL_ISSUER, ACTION_KIND);

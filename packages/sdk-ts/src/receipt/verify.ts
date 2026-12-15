// Off-line verification of one Levyrail receipt signature (ADR-018 §6): a compact JWS checked with
// Web Crypto Ed25519 against a JWKS the caller holds. No network, no new dependency. The steps run in
// the order of ADR-018 §6, and each failure gives one result, never an exception.
import { canonicalize } from "./canonicalize.js";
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
const toBase64url = (b: Uint8Array): string =>
  btoa(String.fromCharCode(...b))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const littleEndian = (b: Uint8Array): bigint =>
  b.reduceRight((n, byte) => (n << 8n) | BigInt(byte), 0n);
const P = 2n ** 255n - 19n;
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
/** A point encoding whose y is below p (RFC 8032 §5.1.3: a larger y is not canonical). */
const canonicalPoint = (b: Uint8Array): boolean => {
  const y = littleEndian(b) & ((1n << 255n) - 1n);
  return y < P;
};

interface UsableKey {
  readonly x: Bytes;
  readonly status: unknown;
}

/** The listed key with this `kid`, if it has exactly the Ed25519 shape of ADR-018 §5; any other
 * shape is treated as absent, never tried. */
const findKey = (jwks: unknown, kid: string): UsableKey | null => {
  const keys = (jwks as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) return null;
  const matches = keys.filter((k: unknown) => (k as { kid?: unknown } | null)?.kid === kid);
  if (matches.length !== 1) return null;
  const k = matches[0] as Record<string, unknown>;
  if (k["kty"] !== "OKP" || k["crv"] !== "Ed25519" || k["alg"] !== "EdDSA") return null;
  if (typeof k["x"] !== "string") return null;
  const x = fromBase64url(k["x"]);
  if (x === null || x.length !== 32 || !canonicalPoint(x)) return null;
  return { x, status: k["status"] };
};

const subtle = (): SubtleCrypto => {
  const s = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (s === undefined) throw new Error("Web Crypto is not available");
  return s;
};

/** Ed25519 over the received bytes, RFC 8032 strict: `S` < `L` and a canonical `R`. */
const ed25519 = async (key: Bytes, signature: Bytes, data: Bytes) => {
  if (signature.length !== 64) return false;
  if (!canonicalPoint(signature.subarray(0, 32))) return false;
  if (littleEndian(signature.subarray(32)) >= L) return false;
  const k = await subtle().importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
  return subtle().verify({ name: "Ed25519" }, k, signature, data);
};

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Verifies one compact JWS of a Levyrail receipt (ADR-018 §6) with a saved JWKS, off-line. The
 * steps: parse the compact form and the exact header, find the `kid`, check the Ed25519 signature,
 * parse the payload and require it to be in RFC 8785 form, check the issuer, apply the key's status.
 */
export const verifyReceipt = async (
  jws: string,
  jwks: unknown,
  options: VerifyOptions = {},
): Promise<SignatureVerdict> => {
  const expectedIssuer = options.expectedIssuer ?? LEVYRAIL_ISSUER;
  const malformed = (kid: string | null = null): SignatureVerdict => ({ result: "malformed", kid });
  if (typeof jws !== "string" || jws.length > MAX_JWS) return malformed();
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
  const expectedHeader = canonicalize({ alg: "EdDSA", kid, typ: TYP });
  if (utf8.decode(headerBytes) !== expectedHeader) return malformed(kid);

  const key = findKey(jwks, kid);
  if (key === null) return { result: "unknown_kid", kid };

  const signed = new TextEncoder().encode(`${h}.${p}`);
  if (!(await ed25519(key.x, signature, signed))) return { result: "invalid_signature", kid };

  // Equal content in another form is `malformed`: Levyrail never signs bytes that are not RFC 8785
  // (ADR-018 §6, C4 (b)). This also refuses a duplicate key, which JSON.parse would merge.
  let text: string;
  let value: unknown;
  try {
    text = utf8.decode(payloadBytes);
    value = JSON.parse(text);
  } catch {
    return malformed(kid);
  }
  const checked = checkSignedReceiptPayload(value);
  if (!checked.ok || canonicalize(value) !== text) return malformed(kid);
  const payload = checked.payload;

  const issuer = (jwks as { issuer?: unknown }).issuer;
  if (payload.iss !== expectedIssuer || issuer !== expectedIssuer)
    return { result: "wrong_issuer", kid, untrusted_payload: payload };

  if (key.status === "active") return { result: "valid", kid, payload };
  if (key.status === "retired") return { result: "valid_key_retired", kid, payload };
  // `revoked`, and any status this library does not know (ADR-018 §6 "Keys").
  return { result: "key_revoked", kid, untrusted_payload: payload };
};

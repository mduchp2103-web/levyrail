import {
  CompactSign,
  type CryptoKey,
  type JSONWebKeySet,
  type KeyObject,
  compactVerify,
  createLocalJWKSet,
} from "jose";
import { jcs } from "./jcs.js";
import { Quote } from "./quote.js";

/** RFC 9864 fully-specified algorithm (instead of the ambiguous "EdDSA"). */
export const QUOTE_ALG = "Ed25519";
/** Where Levyrail publishes its quote-signing keys. */
export const JWKS_PATH = "/.well-known/levyrail-jwks.json";

/** Signs a quote: JWS compact, payload = JCS of the quote, header { alg: "Ed25519", kid }. */
export async function signQuote(
  quote: Quote,
  privateKey: CryptoKey | KeyObject,
  kid: string,
): Promise<string> {
  const parsed = Quote.parse(quote);
  return new CompactSign(new TextEncoder().encode(jcs(parsed)))
    .setProtectedHeader({ alg: QUOTE_ALG, kid })
    .sign(privateKey);
}

export type QuoteVerification =
  | { ok: true; quote: Quote; kid: string }
  | {
      ok: false;
      reason:
        | "malformed"
        | "bad_alg"
        | "unknown_kid"
        | "bad_signature"
        | "not_canonical"
        | "schema"
        | "expired"
        | "not_yet_valid";
      detail?: string;
    };

/**
 * Verifies signature, `alg`, `kid`, schema, canonical payload and validity window
 * (default tolerance 5 seconds).
 */
export async function verifyQuote(
  jws: string,
  jwks: JSONWebKeySet,
  now: Date,
  toleranceSeconds = 5,
): Promise<QuoteVerification> {
  const parts = jws.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p)))
    return { ok: false, reason: "malformed" };
  let header: { alg?: unknown; kid?: unknown };
  try {
    header = JSON.parse(Buffer.from(parts[0] ?? "", "base64url").toString("utf8")) as typeof header;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (header.alg !== QUOTE_ALG) return { ok: false, reason: "bad_alg", detail: String(header.alg) };
  if (typeof header.kid !== "string" || !jwks.keys.some((k) => k.kid === header.kid)) {
    return { ok: false, reason: "unknown_kid" };
  }
  let payload: Uint8Array;
  try {
    ({ payload } = await compactVerify(jws, createLocalJWKSet(jwks), { algorithms: [QUOTE_ALG] }));
  } catch (e) {
    return { ok: false, reason: "bad_signature", detail: (e as Error).message };
  }
  const text = new TextDecoder().decode(payload);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const parsed = Quote.safeParse(value);
  if (!parsed.success)
    return { ok: false, reason: "schema", detail: parsed.error.issues[0]?.message ?? "invalid" };
  if (jcs(value) !== text) return { ok: false, reason: "not_canonical" };
  const t = now.getTime();
  const tol = toleranceSeconds * 1000;
  if (t > Date.parse(parsed.data.expires_at) + tol) return { ok: false, reason: "expired" };
  if (t < Date.parse(parsed.data.issued_at) - tol) return { ok: false, reason: "not_yet_valid" };
  return { ok: true, quote: parsed.data, kid: header.kid };
}

import { type ReceiptVerdict, verifyReceiptSignatures } from "@levyrail/sdk";

import type { ReceiptVerifier, SignatureCheck } from "./receipt-verdict.js";

/**
 * A bare https origin: no path, no query, no trailing slash, no user info. Local, and stricter
 * than the API's `ReceiptIssuer`: a value it refuses only turns the check off.
 */
const ORIGIN = /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/;

const field = (o: unknown, name: string): unknown =>
  typeof o === "object" && o !== null && !Array.isArray(o) && Object.hasOwn(o, name)
    ? (o as Record<string, unknown>)[name]
    : undefined;

/**
 * `revoked_at` of the key the verdict names, from the key set the verdict was made with (ADR-018
 * §5: the keys file lists every key, revoked ones included). `null` when the set gives no date:
 * the line then says the key was revoked, without a date.
 */
const revokedAt = (jwks: unknown, kid: string | null | undefined): unknown => {
  const keys = field(jwks, "keys");
  if (!Array.isArray(keys) || typeof kid !== "string") return null;
  const key: unknown = (keys as readonly unknown[]).find((k) => field(k, "kid") === kid);
  return field(key, "revoked_at") ?? null;
};

/**
 * The SDK's verdict in the words `signatureLine` reads. Nothing is added that the SDK did not
 * say, except the revocation date, which is the key set's own. A verdict the page cannot read
 * fully (a `valid` without `earlier_revoked`) is passed on incomplete, and `signatureLine` then
 * says it does not check out: never "signed" on a guess.
 */
export const webVerdict = (v: ReceiptVerdict, jwks: unknown): unknown => {
  switch (v.result) {
    case "unsigned":
      return { verdict: "unsigned", unsigned_reason: v.unsigned_reason };
    case "valid":
    case "valid_key_retired":
      return {
        verdict: v.result,
        version: v.receipt_version,
        kid: v.kid,
        payload: v.payload,
        older_revoked: field(v, "earlier_revoked"),
      };
    case "key_revoked":
      return { verdict: "key_revoked", revoked_at: revokedAt(jwks, v.kid) };
    case "older_version_signed":
      return {
        verdict: "older_version_signed",
        version: v.receipt_version,
        inner: v.signed_result,
        payload: v.payload,
        unsigned_reason: v.unsigned_reason,
      };
    default:
      return { verdict: v.result };
  }
};

/** The verifier of ADR-018 §6 (`verifyReceiptSignatures`), its verdict in the page's words. */
export const sdkVerifier: ReceiptVerifier = async (receipt, jwks, options) => {
  // The SDK would fall back to its own default issuer: never here, whatever the types say.
  const expectedIssuer: unknown = (options as { expectedIssuer?: unknown } | undefined)
    ?.expectedIssuer;
  if (typeof expectedIssuer !== "string" || !ORIGIN.test(expectedIssuer))
    return { verdict: "malformed" };
  return webVerdict(await verifyReceiptSignatures(receipt, jwks, { expectedIssuer }), jwks);
};

/**
 * The signature check of the public receipt page (ADR-018 §6), or none. The issuer is this
 * deployment's API origin, the same value as the API's `LEVYRAIL_RECEIPT_ISSUER`, given at build
 * time as `VITE_RECEIPT_ISSUER`. Unset, or not a bare https origin: no check at all, so signed
 * receipts show no line and the page never says "signed". There is no default issuer: one
 * borrowed from the keys file or the receipt could make an attacker's own key read as signed.
 * Read on each call, as the other build flags are.
 */
export const receiptSignatureCheck = (): SignatureCheck | undefined => {
  const issuer: unknown = import.meta.env.VITE_RECEIPT_ISSUER;
  if (typeof issuer !== "string" || !ORIGIN.test(issuer)) return undefined;
  return { verifier: sdkVerifier, expectedIssuer: issuer };
};

// Off-line verification of one Levyrail verification receipt (ADR-032 §3.6): the schema
// `levyrail.verification_receipt.v1` under the header typ `levyrail-verification+jws`. Its own entry
// point, never one call for both kinds: an action receipt is `malformed` here, and this kind is
// `malformed` in `verifyReceipt`. The steps and results are those of ADR-018 §6.
import { payloadForms as f } from "./payload.js";
import {
  LEVYRAIL_ISSUER,
  verifyCompact,
  type CheckedPayload,
  type SignatureResult,
} from "./verify.js";

export const VERIFICATION_RECEIPT_V1 = "levyrail.verification_receipt.v1";
const TYP = "levyrail-verification+jws";
/** A 16 KiB payload with this kind's 76-byte header and a 64-byte signature, in base64url: 102 + 1
 * + 21846 + 1 + 86 characters. A longer JWS is `malformed` before its header is read. */
const MAX_JWS = 22036;

export interface VerificationCheck {
  readonly check: string;
  readonly result: "pass" | "fail" | "unknown";
  readonly checked_at: string;
}

/** The signed payload (ADR-032 §3.6): exactly these keys; every value is a string or null. */
export interface VerificationReceiptPayload {
  readonly iss: string;
  readonly schema: typeof VERIFICATION_RECEIPT_V1;
  readonly verification_id: string;
  readonly type: string;
  readonly provider: string;
  readonly object_sha256: string;
  readonly since: string;
  readonly since_by: "caller";
  readonly expected_sha256: string;
  readonly verdict: "VERIFIED" | "MISMATCH" | "NOT_FOUND" | "PENDING" | "UNVERIFIABLE";
  /** The judge's code that decided; null exactly for `VERIFIED`. */
  readonly code: string | null;
  readonly checks: readonly VerificationCheck[];
  readonly matched_by: "reported" | "search" | null;
  readonly failed: string | null;
  readonly external_sha256: string | null;
  readonly duplicate_of: string | null;
  readonly rechecks_of: string | null;
  readonly tier: "lite" | "full";
}

export interface VerificationVerdict {
  readonly result: SignatureResult;
  /** The header's `kid`, once the header is readable. */
  readonly kid: string | null;
  /** The signed payload: only for `valid` and `valid_key_retired`. */
  readonly payload?: VerificationReceiptPayload;
  /** For `key_revoked` and `wrong_issuer`: what the JWS says, which no UI may show as signed. */
  readonly untrusted_payload?: VerificationReceiptPayload;
}

export interface VerifyVerificationOptions {
  /** The issuer to trust; both the JWKS's `issuer` and the payload's `iss` must equal it. */
  readonly expectedIssuer?: string;
  /**
   * The verification the caller asked about (required, as in the Python verifier of #2156): a valid receipt of
   * another verification is `malformed`, so one cannot be shown in place of another.
   */
  readonly expectedVerificationId: string;
}

const KEYS = [
  "iss",
  "schema",
  "verification_id",
  "type",
  "provider",
  "object_sha256",
  "since",
  "since_by",
  "expected_sha256",
  "verdict",
  "code",
  "checks",
  "matched_by",
  "failed",
  "external_sha256",
  "duplicate_of",
  "rechecks_of",
  "tier",
] as const;
const VERDICTS = ["VERIFIED", "MISMATCH", "NOT_FOUND", "PENDING", "UNVERIFIABLE"];
const PROVIDER = /^[a-z][a-z0-9_]{0,31}$/;

const nullOr = <T>(v: unknown, read: (v: unknown) => T): T | null => (v === null ? null : read(v));

const parse = (v: unknown): VerificationReceiptPayload => {
  if (!f.isObject(v)) throw new f.Bad("$", "not an object");
  if (v["schema"] !== VERIFICATION_RECEIPT_V1) throw new f.Bad("$.schema", "not a known schema");
  const top = f.exact(v, "$", KEYS);
  const iss = f.text(top["iss"], "$.iss", f.ISSUER);
  if (iss.length > 8 + 253 + 6) throw new f.Bad("$.iss", "too long");
  f.text(top["verification_id"], "$.verification_id", f.UUID);
  f.text(top["type"], "$.type", f.ACTION_TYPE);
  f.text(top["provider"], "$.provider", PROVIDER);
  f.text(top["object_sha256"], "$.object_sha256", f.HASH);
  f.time(top["since"], "$.since");
  f.oneOf(top["since_by"], "$.since_by", ["caller"]);
  f.text(top["expected_sha256"], "$.expected_sha256", f.HASH);
  const verdict = f.oneOf(top["verdict"], "$.verdict", VERDICTS);
  // `code` is the judge's code that decided: null exactly for VERIFIED (ADR-032 §3.6).
  if (verdict === "VERIFIED") {
    if (top["code"] !== null) throw new f.Bad("$.code", "set for VERIFIED");
  } else f.text(top["code"], "$.code", f.CHECK);
  const checks = top["checks"];
  if (!Array.isArray(checks)) throw new f.Bad("$.checks", "not an array");
  // An index loop, so a hole of a sparse array is refused as "not an object".
  for (let i = 0; i < checks.length; i++) {
    const p = `$.checks[${String(i)}]`;
    const e = f.exact(checks[i], p, ["check", "result", "checked_at"]);
    f.text(e["check"], `${p}.check`, f.CHECK);
    f.oneOf(e["result"], `${p}.result`, f.RESULTS);
    f.time(e["checked_at"], `${p}.checked_at`);
    if (i > 0 && f.order(checks[i - 1] as VerificationCheck, e as unknown as VerificationCheck) > 0)
      throw new f.Bad(p, "out of order: checked_at, then check, then result");
  }
  // null only when nothing was matched, so never for VERIFIED (ADR-032 §3.6, amended 24/12)
  if (verdict === "VERIFIED" || top["matched_by"] !== null)
    f.oneOf(top["matched_by"], "$.matched_by", ["reported", "search"]);
  nullOr(top["failed"], (m) => f.text(m, "$.failed", f.CHECK));
  nullOr(top["external_sha256"], (m) => f.text(m, "$.external_sha256", f.HASH));
  nullOr(top["duplicate_of"], (m) => f.text(m, "$.duplicate_of", f.UUID));
  nullOr(top["rechecks_of"], (m) => f.text(m, "$.rechecks_of", f.UUID));
  f.oneOf(top["tier"], "$.tier", ["lite", "full"]);
  return v as unknown as VerificationReceiptPayload;
};

/**
 * Checks that `value` (already parsed from JSON) is a `levyrail.verification_receipt.v1` payload
 * with exactly its keys and forms (ADR-032 §3.6). The verifier checks the issuer and the bytes.
 */
export const checkVerificationReceiptPayload = (
  value: unknown,
): CheckedPayload<VerificationReceiptPayload> & { readonly path?: string } => {
  try {
    return { ok: true, payload: parse(value) };
  } catch (e) {
    if (e instanceof f.Bad) return { ok: false, path: e.path };
    throw e;
  }
};

/**
 * Verifies one compact JWS of a Levyrail verification receipt (ADR-032 §3.6) with a saved JWKS,
 * off-line: the steps of ADR-018 §6 with this kind's header and schema. A receipt of another
 * verification than `expectedVerificationId` is `malformed`, checked after the payload's form and
 * before the issuer.
 */
export const verifyVerificationReceipt = async (
  jws: string,
  jwks: unknown,
  options: VerifyVerificationOptions,
): Promise<VerificationVerdict> => {
  // Read once: a getter could answer differently on a second read.
  const id: unknown = (options as Partial<VerifyVerificationOptions> | null | undefined)
    ?.expectedVerificationId;
  if (typeof id !== "string") throw new TypeError("expectedVerificationId is required");
  return verifyCompact(jws, jwks, options.expectedIssuer ?? LEVYRAIL_ISSUER, {
    typ: TYP,
    maxJws: MAX_JWS,
    asciiOnly: true,
    check: checkVerificationReceiptPayload,
    sameObject: (p) => p.verification_id === id,
  });
};

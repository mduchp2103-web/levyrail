// Off-line verification of one confirmation's JWS (ADR-034 §3.3; ADR-018 §2 as amended): the schema
// `levyrail.confirmation.v1` under the header typ `levyrail-confirmation+jws`. A person's
// confirmation that Levyrail recorded and signed: not that person's signature, nothing about who
// they are, and no verification of its own. Its own entry point: every other kind is `malformed`
// here at the header, and this kind is `malformed` in the other verifiers.
import { payloadForms as f } from "./payload.js";
import {
  LEVYRAIL_ISSUER,
  verifyCompact,
  type CheckedPayload,
  type SignatureResult,
} from "./verify.js";

export const CONFIRMATION_V1 = "levyrail.confirmation.v1";
const TYP = "levyrail-confirmation+jws";
/** A 16 KiB payload with this kind's header and a 64-byte signature, in base64url (ADR-018a §2.4). */
const MAX_JWS = 22036;

/** The signed payload (ADR-034 §3.3): exactly these keys; `receipt_version` is the one integer. */
export interface ConfirmationPayload {
  readonly iss: string;
  readonly schema: typeof CONFIRMATION_V1;
  readonly confirmation_id: string;
  readonly receipt_kind: "action" | "verification";
  readonly receipt_id: string;
  readonly receipt_version: number;
  readonly receipt_payload_sha256: string;
  /** `client`: through a link sent to the address the agency registered; not who clicked. */
  readonly as: "agency" | "client";
  /** `email_link` and `agency_registered_email`: a link sent to the address the agency registered (ADR-034 §9). */
  readonly channel: "session" | "email_link" | "agency_registered_email";
  /** Set exactly on a withdrawal: the confirmation it withdraws. */
  readonly withdraws: string | null;
  readonly confirmed_at: string;
}

export interface ConfirmationVerdict {
  /**
   * `valid`: Levyrail signed this row. Read `payload.withdraws` first: when it is set, the row
   * withdraws that confirmation and confirms nothing.
   */
  readonly result: SignatureResult;
  readonly kid: string | null;
  /** The signed payload: only for `valid` and `valid_key_retired`. */
  readonly payload?: ConfirmationPayload;
  /** For `key_revoked` and `wrong_issuer`: what the JWS says, which no UI may show as signed. */
  readonly untrusted_payload?: ConfirmationPayload;
  /**
   * Always true: a lone JWS cannot show that a later row withdrew it, so `valid` is never "still
   * confirmed". The receipt's list (`GET …/confirmations`) or a newer pack gives the state.
   */
  readonly status_not_checked: true;
}

export interface VerifyConfirmationOptions {
  /** The issuer to trust; both the JWKS's `issuer` and the payload's `iss` must equal it. */
  readonly expectedIssuer?: string;
  /** The confirmation asked about (required), lower case as signed: another one is `malformed`. */
  readonly expectedConfirmationId: string;
}

const KEYS = [
  "iss",
  "schema",
  "confirmation_id",
  "receipt_kind",
  "receipt_id",
  "receipt_version",
  "receipt_payload_sha256",
  "as",
  "channel",
  "withdraws",
  "confirmed_at",
] as const;

const parse = (v: unknown): ConfirmationPayload => {
  if (!f.isObject(v)) throw new f.Bad("$", "not an object");
  if (v["schema"] !== CONFIRMATION_V1) throw new f.Bad("$.schema", "not a known schema");
  const top = f.exact(v, "$", KEYS);
  const iss = f.text(top["iss"], "$.iss", f.ISSUER);
  if (iss.length > 8 + 253 + 6) throw new f.Bad("$.iss", "too long");
  const own = f.text(top["confirmation_id"], "$.confirmation_id", f.UUID);
  const kind = f.oneOf(top["receipt_kind"], "$.receipt_kind", ["action", "verification"]);
  f.text(top["receipt_id"], "$.receipt_id", f.UUID);
  const rv = top["receipt_version"];
  if (typeof rv !== "number" || !Number.isSafeInteger(rv) || rv < 1)
    throw new f.Bad("$.receipt_version", "not an integer of at least 1");
  f.text(top["receipt_payload_sha256"], "$.receipt_payload_sha256", f.HASH);
  const who = f.oneOf(top["as"], "$.as", ["agency", "client"]);
  const channel = f.oneOf(top["channel"], "$.channel", [
    "session",
    "email_link",
    "agency_registered_email",
  ]);
  if (top["withdraws"] !== null) f.text(top["withdraws"], "$.withdraws", f.UUID);
  f.time(top["confirmed_at"], "$.confirmed_at");
  // an agency confirms in a session; a client only through the e-mailed link (ADR-034 §3.2)
  if ((who === "agency") !== (channel === "session"))
    throw new f.Bad(
      "$.channel",
      "agency is session, client is email_link or agency_registered_email",
    );
  if (kind === "verification" && rv !== 1)
    throw new f.Bad("$.receipt_version", "a verification is version 1");
  if (top["withdraws"] === own) throw new f.Bad("$.withdraws", "a row cannot withdraw itself");
  return v as unknown as ConfirmationPayload;
};

/**
 * Checks that `value` (already parsed from JSON) is a `levyrail.confirmation.v1` payload with exactly
 * its keys and forms (ADR-034 §3.3). The verifier checks the issuer, the id and the bytes.
 */
export const checkConfirmationPayload = (
  value: unknown,
): CheckedPayload<ConfirmationPayload> & { readonly path?: string } => {
  try {
    return { ok: true, payload: parse(value) };
  } catch (e) {
    if (e instanceof f.Bad) return { ok: false, path: e.path };
    throw e;
  }
};

/**
 * Verifies one compact JWS of a confirmation (ADR-034 §3.3) with a saved JWKS, off-line: the steps
 * of ADR-018 §6 with this kind's header and schema. A confirmation other than
 * `expectedConfirmationId` is `malformed`, checked after the payload's form and before the issuer.
 * The answer always carries `status_not_checked`.
 *
 * A withdrawal is `valid` too: read `payload.withdraws` first; when it is set, this row withdraws
 * that confirmation and confirms nothing. Nor is the row compared with any receipt: before you show
 * it beside one, compare `receipt_kind`, `receipt_id`, `receipt_version` and `receipt_payload_sha256`
 * (the SHA-256 of the payload bytes of that receipt's own verified JWS) yourself.
 */
export const verifyConfirmation = async (
  jws: string,
  jwks: unknown,
  options: VerifyConfirmationOptions,
): Promise<ConfirmationVerdict> => {
  // Read once: a getter could answer differently on a second read.
  const id: unknown = (options as Partial<VerifyConfirmationOptions> | null | undefined)
    ?.expectedConfirmationId;
  if (typeof id !== "string") throw new TypeError("expectedConfirmationId is required");
  const v = await verifyCompact(jws, jwks, options.expectedIssuer ?? LEVYRAIL_ISSUER, {
    typ: TYP,
    maxJws: MAX_JWS,
    asciiOnly: true,
    check: checkConfirmationPayload,
    sameObject: (p) => p.confirmation_id === id,
  });
  return { ...v, status_not_checked: true };
};

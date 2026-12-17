/**
 * What a receipt's signatures say, from the verifier of ADR-018 §6, in the cases of ADR-018 §7.
 *
 * The verifier is `verifyReceiptSignatures` of `@levyrail/sdk`; `receipt-check.ts` maps its
 * verdict into the shape read here, and the public page passes it in only when the build names an
 * issuer (`VITE_RECEIPT_ISSUER`).
 */
import type { SignatureVerdict } from "./SignatureNote.js";

/** The receipt keys (ADR-018 §5, spec §6.6d): public, no session. */
export const RECEIPT_KEYS_PATH = "/.well-known/levyrail-receipt-keys.json";

/** The verifier's answer, mapped. Read as `unknown`: an unknown verdict does not check out. */
export type ReceiptVerifier = (
  receipt: unknown,
  jwks: unknown,
  options: { readonly expectedIssuer: string },
) => Promise<unknown>;

/**
 * What the page needs to check a signature: the verifier, and the issuer it must accept.
 * `expectedIssuer` is required (ADR-018 §6): this deployment's own configured API origin, the
 * value of the API's `LEVYRAIL_RECEIPT_ISSUER`, set at build time by whoever wires PR 2c. Never
 * take it from the keys file (`issuer`) or from the receipt (`iss`): a borrowed issuer with the
 * attacker's own key would then read as signed.
 */
export interface SignatureCheck {
  readonly verifier: ReceiptVerifier;
  readonly expectedIssuer: string;
}

/** A §7 case that `SignatureNote` does not hold yet (amended in #1388). */
export type ExtraLine =
  | {
      /** `key_revoked` while the receipt names `unsigned_reason`; `revokedOn` null: no date. */
      readonly kind: "unsigned_earlier_revoked";
      readonly revokedOn: string | null;
    }
  | { readonly kind: "key_revoked_undated" }
  | {
      readonly kind: "older_version_signed";
      readonly version: number;
      readonly retired: boolean;
      /** What version M's signed payload says (ADR-018 §6, §7): shown beside the text. */
      readonly execution: "SUCCEEDED" | "FAILED" | "UNKNOWN";
      readonly verification: "VERIFIED" | "FAILED" | "UNKNOWN" | "NOT_CHECKED";
      /** The receipt's own `unsigned_reason`: which §7 sentence applies. */
      readonly reason: "not_yet" | "held" | "other";
    };

export type SignatureLine =
  | { readonly note: "standard"; readonly verdict: SignatureVerdict }
  | { readonly note: "extra"; readonly line: ExtraLine };

const NOT_OK: SignatureLine = { note: "standard", verdict: { kind: "does_not_check_out" } };
const standard = (verdict: SignatureVerdict): SignatureLine => ({ note: "standard", verdict });

const field = (o: unknown, name: string): unknown =>
  typeof o === "object" && o !== null ? (o as Record<string, unknown>)[name] : undefined;
const isVersion = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
/** A UTC instant as the API writes them (`2026-12-02T10:00:00Z`, optional fraction), a real day. */
const isInstant = (v: unknown): v is string =>
  typeof v === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(v) &&
  !Number.isNaN(Date.parse(v)) &&
  new Date(Date.parse(v)).toISOString().slice(0, 10) === v.slice(0, 10);
/** `2026-12-10T08:00:00Z` → `2026-12-10`; anything else is not a date this page prints. */
const day = (v: unknown): string | null => (isInstant(v) ? v.slice(0, 10) : null);

const EXECUTION = ["SUCCEEDED", "FAILED", "UNKNOWN"] as const;
const VERIFICATION = ["VERIFIED", "FAILED", "UNKNOWN", "NOT_CHECKED"] as const;
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T =>
  typeof v === "string" && (list as readonly string[]).includes(v);
/**
 * The verdict's payload is the one this line speaks for: signed by the expected issuer, for the
 * version the verdict names. The verifier checks both already; a disagreement here means the
 * answer cannot be shown as signed.
 */
const payloadOf = (verdict: unknown, version: number, expectedIssuer: string): unknown => {
  const payload = field(verdict, "payload");
  return field(payload, "iss") === expectedIssuer && field(payload, "receipt_version") === version
    ? payload
    : undefined;
};

/** `target.host` of a receipt or a signed payload, if any. */
const hostOf = (o: unknown): unknown => field(field(o, "target"), "host");

const UNSIGNED: Readonly<Record<string, "sandbox" | "held" | "before_signing" | "not_yet">> = {
  sandbox: "sandbox",
  held_for_review: "held",
  before_signing_started: "before_signing",
  not_signed_yet: "not_yet",
};

/**
 * The line for one verdict. `receipt` is the answer the verdict was made from: its unsigned
 * `signatures[]` labels give `signed_at` (recorded by Levyrail, not signed), and its
 * `unsigned_reason` picks the §7 sentence. Anything not exactly a known verdict does not check
 * out (ADR-018 §6: unknown verdicts never read as signed).
 */
export function signatureLine(
  verdict: unknown,
  receipt: unknown,
  expectedIssuer: string,
): SignatureLine {
  const kind = field(verdict, "verdict");
  const reason = field(receipt, "unsigned_reason");
  switch (kind) {
    case "unsigned": {
      const r = field(verdict, "unsigned_reason");
      const known = typeof r === "string" && Object.hasOwn(UNSIGNED, r) ? UNSIGNED[r] : undefined;
      return standard({ kind: "unsigned", reason: known ?? "other" });
    }
    case "valid":
    case "valid_key_retired": {
      const version = field(verdict, "version");
      const kid = field(verdict, "kid");
      const older = field(verdict, "older_revoked");
      if (!isVersion(version) || !isText(kid) || typeof older !== "boolean") return NOT_OK;
      const payload = payloadOf(verdict, version, expectedIssuer);
      if (payload === undefined) return NOT_OK;
      // Spec §6.6d: a set `unsigned_reason` means the content shown is not signed, whatever a
      // verifier says; the two disagreeing is not a signature this page may show.
      if (reason !== null && reason !== undefined) return NOT_OK;
      // The label of exactly this signature: the API built both from one row, so none is wrong.
      const labels = field(receipt, "signatures");
      // A valid signature speaks for the content shown only when it signs the latest version the
      // receipt lists; for an older one the verifier says `older_version_signed`. A `valid` for
      // an older version is a disagreement, never shown as signed.
      if (!Array.isArray(labels)) return NOT_OK;
      const versions = (labels as readonly unknown[]).map((l) => field(l, "receipt_version"));
      // `some`, not `Math.max(...)`: a list of any length is read without spreading it.
      if (!versions.every(isVersion) || versions.some((v) => v > version)) return NOT_OK;
      const label: unknown = (labels as readonly unknown[]).find(
        (l) => field(l, "receipt_version") === version && field(l, "kid") === kid,
      );
      const signedAt = field(label, "signed_at");
      if (!isInstant(signedAt)) return NOT_OK;
      return standard({
        kind: "valid",
        version,
        kid,
        signedAt,
        retired: kind === "valid_key_retired",
        earlierRevoked: older,
        // The SDK compares a host only against `payload.target` (ADR-018 §6, amended #1477): a
        // generic action's payload signs no target, so a host the receipt shows is not signed.
        hostUnsigned: isText(hostOf(receipt)) && hostOf(payload) !== hostOf(receipt),
      });
    }
    case "key_revoked": {
      const raw = field(verdict, "revoked_at");
      const revokedOn = day(raw);
      if (raw !== null && revokedOn === null) return NOT_OK;
      // §7, amended in #1388: the receipt says why its own content is not signed.
      if (typeof reason === "string")
        return { note: "extra", line: { kind: "unsigned_earlier_revoked", revokedOn } };
      return revokedOn === null
        ? { note: "extra", line: { kind: "key_revoked_undated" } }
        : standard({ kind: "key_revoked", revokedOn });
    }
    case "older_version_signed": {
      const version = field(verdict, "version");
      const inner = field(verdict, "inner");
      if (!isVersion(version) || (inner !== "valid" && inner !== "valid_key_retired"))
        return NOT_OK;
      const payload = payloadOf(verdict, version, expectedIssuer);
      const execution = field(field(payload, "execution"), "status");
      const verification = field(field(payload, "verification"), "status");
      if (!oneOf(EXECUTION, execution) || !oneOf(VERIFICATION, verification)) return NOT_OK;
      const own = field(verdict, "unsigned_reason");
      return {
        note: "extra",
        line: {
          kind: "older_version_signed",
          version,
          retired: inner === "valid_key_retired",
          execution,
          verification,
          reason:
            own === "not_signed_yet" ? "not_yet" : own === "held_for_review" ? "held" : "other",
        },
      };
    }
    default:
      // unknown_kid, invalid_signature, malformed, wrong_issuer, payload_mismatch, and any
      // verdict this page does not know (ADR-023 adds key_revoked_anchored_before later).
      return NOT_OK;
  }
}

/** The words of an `ExtraLine` (ADR-018 §7) and its tone: a revoked key warns, the rest is neutral. */
export function extraWords(line: ExtraLine): { readonly text: string; readonly warning: boolean } {
  switch (line.kind) {
    case "unsigned_earlier_revoked":
      return {
        text:
          line.revokedOn === null
            ? "Not signed; an earlier version's signature is no longer trusted: Levyrail revoked its key"
            : `Not signed; an earlier version's signature is no longer trusted: Levyrail revoked its key on ${line.revokedOn}`,
        warning: true,
      };
    case "key_revoked_undated":
      return { text: "Signature no longer trusted: Levyrail revoked this key", warning: true };
    case "older_version_signed": {
      const v = `version ${String(line.version)}`;
      const signed = `signed by Levyrail${line.retired ? ", key since retired" : ""}`;
      const lead =
        line.reason === "not_yet"
          ? `Not signed yet: this content is newer than ${v}, which was ${signed}`
          : line.reason === "held"
            ? `Not signed: held for review by Levyrail; ${v} was ${signed}`
            : `Not signed; ${v} was ${signed}`;
      return {
        text: `${lead}. Version ${String(line.version)} recorded execution ${line.execution} and verification ${line.verification}. What is shown here is not covered by that signature.`,
        warning: false,
      };
    }
  }
}

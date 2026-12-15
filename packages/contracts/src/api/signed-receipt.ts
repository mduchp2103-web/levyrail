import { z } from "zod";
import { OutRfc3339 } from "./common.js";

/**
 * Signed receipts (ADR-018, ADR-018a; docs/api-spec-v1.md §6.6d): the `signatures[]` that both
 * receipts carry, whether the current content is signed and why not, and the public keys of
 * `GET /.well-known/levyrail-receipt-keys.json`. All `planned` until the worker signs on production:
 * a receipt served before that has neither field. Nothing here is signed: `receipt_version`, `kid`
 * and `signed_at` beside a JWS are labels, and a verifier trusts only what is inside the JWS.
 */

/** `lr-<yyyymm>-<8 hex>`: the month the key was made and the start of sha256 of its public key. */
export const ReceiptKid = z.string().regex(/^lr-[0-9]{4}(0[1-9]|1[0-2])-[0-9a-f]{8}$/);

/** Base64url without padding (RFC 7515 §2). */
const B64U = "[A-Za-z0-9_-]+";
/**
 * A compact JWS: three base64url parts. The payload is at most 16 KiB of JCS (ADR-018 §2): 95
 * characters of header, 21 846 of payload and 86 of signature, with the two dots 22 029 at most.
 * The header and the signature are checked by the verifier.
 */
export const CompactJws = z
  .string()
  .max(22029)
  .regex(new RegExp(`^${B64U}\\.${B64U}\\.${B64U}$`));

/** One signature of one receipt version (ADR-018 §4). */
export const ReceiptSignature = z
  .object({
    receipt_version: z.number().int().min(1),
    kid: ReceiptKid,
    jws: CompactJws,
    /** When Levyrail recorded the signature; not part of it. */
    signed_at: OutRfc3339,
  })
  .strict();
export type ReceiptSignature = z.infer<typeof ReceiptSignature>;

/**
 * Only the action's own signatures, newest `receipt_version` first, then oldest `signed_at` first
 * (ADR-018 §4). `[]` means not signed, never an error.
 */
export const ReceiptSignatures = z
  .array(ReceiptSignature)
  .max(1000)
  .refine(
    // unique `(receipt_version, kid)` of the action (ADR-018a §2.4)
    (s) => new Set(s.map((x) => `${String(x.receipt_version)} ${x.kid}`)).size === s.length,
    { message: "a version is signed once by a key" },
  )
  .refine(
    (s) =>
      s.every((x, i) => {
        const prev = s[i - 1];
        if (prev === undefined) return true;
        if (prev.receipt_version !== x.receipt_version)
          return prev.receipt_version > x.receipt_version;
        return Date.parse(prev.signed_at) <= Date.parse(x.signed_at);
      }),
    { message: "newest receipt_version first, then oldest signed_at first" },
  );

/**
 * Why the action's current content is not signed (ADR-018 §4 and §7, amended by #1388: the API
 * tells the UI which case applies). `null` exactly when the current content is the newest signed
 * payload. Beside older signatures only `not_signed_yet` and `held_for_review` can appear.
 * - `sandbox`: a sandbox action is never signed (only on the private receipt; a sandbox action is
 *   never public);
 * - `held_for_review`: the receipt is held for manual review (too large, or the data drifted);
 * - `before_signing_started`: its last change was before the first key's `activated_at`, and none
 *   since;
 * - `not_signed_yet`: any other case;
 * - `test_network` (`planned`, spec §4.14a): an x402 payment on a test network, never signed and
 *   never public.
 */
export const UNSIGNED_REASONS = [
  "sandbox",
  "held_for_review",
  "before_signing_started",
  "not_signed_yet",
  "test_network",
] as const;
export const UnsignedReason = z.enum(UNSIGNED_REASONS);
/** A sandbox action and a test-network payment are never public. */
type PublicReason = Exclude<(typeof UNSIGNED_REASONS)[number], "sandbox" | "test_network">;
export const PublicUnsignedReason = z.enum(
  UNSIGNED_REASONS.filter((r) => r !== "sandbox" && r !== "test_network") as [
    PublicReason,
    ...PublicReason[],
  ],
);

/** Reasons that describe an action never signed, so they never come with a signature. */
const NEVER_SIGNED_REASONS: readonly string[] = [
  "sandbox",
  "before_signing_started",
  "test_network",
];

/**
 * The signing fields of a receipt are both absent (served before signing exists) or both there
 * (ADR-018 §4, amended by #1388). `signatures: []` needs a reason; with signatures, `null` means
 * the current content is signed, and `not_signed_yet` or `held_for_review` mean an older version is
 * signed and the current content is not.
 */
export const checkSigningFields = (
  r: { signatures?: unknown[] | undefined; unsigned_reason?: string | null | undefined },
  fail: (path: (string | number)[], message: string) => void,
): void => {
  if ((r.signatures === undefined) !== (r.unsigned_reason === undefined)) {
    fail(["unsigned_reason"], "signatures and unsigned_reason are served together");
    return;
  }
  if (r.signatures === undefined) return;
  if (r.signatures.length === 0) {
    if (r.unsigned_reason === null)
      fail(["unsigned_reason"], "an unsigned receipt says why: unsigned_reason is not null");
    return;
  }
  const reason = r.unsigned_reason;
  if (typeof reason === "string" && NEVER_SIGNED_REASONS.includes(reason))
    fail(["unsigned_reason"], `${reason} describes an action never signed`);
};

/**
 * The API's public origin (ADR-018 §2, ADR-018a §2.1): `https://` and a host, no path and no
 * trailing slash; or, for development only, `http://localhost` or `http://127.0.0.1`, as the
 * database admits (`receipt_signing_keys_issuer`). A production JWKS always names an `https` origin.
 */
const DnsLabel = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
export const ReceiptIssuer = z
  .string()
  .max(8 + 253 + 6)
  .regex(
    new RegExp(
      `^(https://${DnsLabel}(\\.${DnsLabel})*|http://(localhost|127\\.0\\.0\\.1))(:[0-9]{1,5})?$`,
    ),
  );

/** An Ed25519 public key of Levyrail (ADR-018 §5): no private member, ever. */
export const ReceiptKey = z
  .object({
    kty: z.literal("OKP"),
    crv: z.literal("Ed25519"),
    alg: z.literal("EdDSA"),
    use: z.literal("sig"),
    kid: ReceiptKid,
    /** The raw 32-byte public key, base64url without padding (43 characters). */
    x: z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
    status: z.enum(["active", "retired", "revoked"]),
    created_at: OutRfc3339,
    /** May be in the future: a key is listed before it signs (ADR-018a §2.6). */
    activated_at: OutRfc3339,
    retired_at: OutRfc3339.nullable(),
    revoked_at: OutRfc3339.nullable(),
    /**
     * The earliest time the private key may have been in other hands (ADR-023 §4.3, amending
     * ADR-018 §5): set exactly on a revoked key, at or after `created_at` and at or before
     * `revoked_at`. A verifier compares an on-chain anchor with it, never with `revoked_at`.
     */
    untrusted_from: OutRfc3339.nullable(),
  })
  .strict()
  .refine((k) => (k.untrusted_from === null) === (k.revoked_at === null), {
    message: "untrusted_from is set exactly on a revoked key",
    path: ["untrusted_from"],
  })
  .refine(
    (k) =>
      k.untrusted_from === null ||
      k.revoked_at === null ||
      (Date.parse(k.created_at) <= Date.parse(k.untrusted_from) &&
        Date.parse(k.untrusted_from) <= Date.parse(k.revoked_at)),
    { message: "untrusted_from is between created_at and revoked_at", path: ["untrusted_from"] },
  )
  .refine(
    (k) =>
      k.status ===
      (k.revoked_at !== null ? "revoked" : k.retired_at !== null ? "retired" : "active"),
    {
      message: "status is revoked if revoked_at is set, else retired if retired_at is set",
      path: ["status"],
    },
  );
export type ReceiptKey = z.infer<typeof ReceiptKey>;

/**
 * `GET /.well-known/levyrail-receipt-keys.json` (ADR-018 §5): the keys of this deployment's issuer
 * only; retired and revoked keys stay listed for ever. A verifier treats a `status` it does not
 * know as `revoked`, and a key of another shape as absent.
 */
export const ReceiptKeysResponse = z
  .object({
    issuer: ReceiptIssuer,
    keys: z
      .array(ReceiptKey)
      .max(1000)
      .refine((k) => new Set(k.map((x) => x.kid)).size === k.length, {
        message: "a kid is listed once",
      }),
  })
  .strict();
export type ReceiptKeysResponse = z.infer<typeof ReceiptKeysResponse>;

// The signing fields of a receipt (ADR-018 §4, ADR-018a §2.4; spec §6.6d): `signatures[]` and
// `unsigned_reason`, read in the same snapshot as the receipt body. The compact JWS is rebuilt here
// from what the database holds: the protected header is fixed by the `kid` (ADR-018 §1), the
// payload and the signature are stored bytes. Nothing is signed or verified in this file.
import { listReceiptSignatures, receiptUnsignedReason, type Db } from "@levyrail/db";
import { PublicHost, type ReceiptSignature } from "@levyrail/contracts/api";

type UnsignedReason = Awaited<ReturnType<typeof receiptUnsignedReason>>;

export interface SigningFields {
  readonly signatures: ReceiptSignature[];
  readonly unsigned_reason: UnsignedReason;
}

/**
 * What `readSigningFields` finds: the two fields of the receipt, and the `target.host` of the newest
 * signed payload (ADR-018a §2.5), which is not a field of its own.
 */
export interface SigningRead {
  readonly fields: SigningFields;
  /** The public host the worker signed for this action's site, or null (none signed, or none in the payload). */
  readonly targetHost: string | null;
}

/**
 * `target.host` of a signed payload. The route never computes it from the site's `base_url`
 * (ADR-018a §2.5: `receipt_link_host` is a string rule, not a URL parse); it reads what was signed,
 * so the private and the public receipt show the same value as the signature. Anything that is not
 * a public host (an unreadable payload, no target, a host the contract refuses) is no host.
 */
export function signedTargetHost(payload: Uint8Array): string | null {
  try {
    const p: unknown = JSON.parse(Buffer.from(payload).toString("utf8"));
    const target = (p as { target?: unknown } | null)?.target;
    const host = (target as { host?: unknown } | null | undefined)?.host;
    const parsed = PublicHost.safeParse(host);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const b64u = (b: Uint8Array): string => Buffer.from(b).toString("base64url");

/**
 * The JCS of `{"alg","kid","typ"}` (RFC 8785 sorts the members by name, so this literal is the
 * canonical form), base64url without padding. A `kid` is `lr-<yyyymm>-<8 hex>`: no character that
 * JSON would escape.
 */
const headerOf = (kid: string): string =>
  b64u(Buffer.from(`{"alg":"EdDSA","kid":"${kid}","typ":"levyrail-receipt+jws"}`, "utf8"));

/**
 * Both fields of one action (and the signed target host), or null when the API has no issuer (a receipt served before signing
 * is configured has neither field, and the contract admits that). Call it inside the same
 * `withOrgSnapshot` as the receipt body: a signature committed between two reads would pair an old
 * list with a reason about newer rows (`listReceiptSignatures`).
 */
export async function readSigningFields(
  tx: Db,
  actionId: string,
  issuer: string | null | undefined,
): Promise<SigningRead | null> {
  if (issuer === null || issuer === undefined) return null;
  const rows = await listReceiptSignatures(tx, actionId);
  const reason = await receiptUnsignedReason(tx, actionId, issuer);
  return {
    fields: {
      signatures: rows.map((r) => ({
        receipt_version: r.receiptVersion,
        kid: r.kid,
        jws: `${headerOf(r.kid)}.${b64u(r.payload)}.${b64u(r.signature)}`,
        signed_at: r.signedAt.toISOString(),
      })),
      unsigned_reason: reason,
    },
    // Newest version first (`listReceiptSignatures`); the host is the same in every version.
    targetHost: rows[0] === undefined ? null : signedTargetHost(rows[0].payload),
  };
}

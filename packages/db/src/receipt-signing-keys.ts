import { asc, eq } from "drizzle-orm";
import type { Db } from "./db.js";
import { receiptSigningKeys, type RECEIPT_KEY_REVOKE_REASONS } from "./schema.js";

/** ADR-018 §5: `revoked` if `revoked_at` is set, else `retired` if `retired_at` is set, else `active`. */
export type ReceiptSigningKeyStatus = "active" | "retired" | "revoked";

/**
 * One public key of the JWKS (ADR-018 §5, ADR-018a §2.3). Only public data: the table holds no
 * private key at all. `activatedAt` may be in the future: a key is listed from `createdAt`.
 */
export interface ReceiptSigningKeyRow {
  readonly kid: string;
  readonly alg: "EdDSA";
  readonly crv: "Ed25519";
  /** The raw 32-byte Ed25519 public key; the route encodes it as the JWK's `x` (base64url). */
  readonly publicKey: Uint8Array;
  readonly status: ReceiptSigningKeyStatus;
  readonly createdAt: Date;
  readonly activatedAt: Date;
  readonly retiredAt: Date | null;
  readonly revokedAt: Date | null;
  readonly revokeReason: (typeof RECEIPT_KEY_REVOKE_REASONS)[number] | null;
}

/**
 * Every key of one issuer, oldest first (`created_at`, then `kid`), whatever its status: retired
 * and revoked keys stay listed for ever (ADR-018 §5). Keys of other issuers are never returned.
 * The table is a global reference table (no tenant, no row-level security), readable by
 * `levyrail_app`; call it on the API's pool with no org in the session.
 */
export async function listReceiptSigningKeys(
  db: Db,
  issuer: string,
): Promise<readonly ReceiptSigningKeyRow[]> {
  const rows = await db
    .select({
      kid: receiptSigningKeys.kid,
      alg: receiptSigningKeys.alg,
      crv: receiptSigningKeys.crv,
      publicKey: receiptSigningKeys.publicKey,
      createdAt: receiptSigningKeys.createdAt,
      activatedAt: receiptSigningKeys.activatedAt,
      retiredAt: receiptSigningKeys.retiredAt,
      revokedAt: receiptSigningKeys.revokedAt,
      revokeReason: receiptSigningKeys.revokeReason,
    })
    .from(receiptSigningKeys)
    .where(eq(receiptSigningKeys.issuer, issuer))
    .orderBy(asc(receiptSigningKeys.createdAt), asc(receiptSigningKeys.kid));
  return rows.map((r) => {
    // The table's CHECKs pin both; a different value is a corrupt row, never served.
    if (r.alg !== "EdDSA" || r.crv !== "Ed25519") {
      throw new Error(`receipt_signing_keys ${r.kid}: unexpected alg/crv`);
    }
    return {
      ...r,
      alg: "EdDSA",
      crv: "Ed25519",
      publicKey: new Uint8Array(r.publicKey),
      status: r.revokedAt !== null ? "revoked" : r.retiredAt !== null ? "retired" : "active",
    };
  });
}

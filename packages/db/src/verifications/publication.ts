// ADR-032 §3.6a (migration 0185): publishing a verification and the public read of its page, the
// twin of receipt-publication.ts. The tenant of a publication comes from the session (withOrg),
// never from an argument; the public read runs with no org in the session.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/**
 * Why the database refused a publication. `verification_not_found` is one answer for an unknown
 * verification and another org's (an agency's client included).
 */
export const VERIFICATION_PUBLICATION_ERROR_CODES = [
  "verification_not_found",
  "not_publishable",
  "public_id_invalid",
] as const;
export type VerificationPublicationErrorCode =
  (typeof VERIFICATION_PUBLICATION_ERROR_CODES)[number];

export class VerificationPublicationError extends Error {
  constructor(
    readonly code: VerificationPublicationErrorCode,
    readonly detail: string,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = "VerificationPublicationError";
  }
}

/** A new public id: 16 random bytes in base64url (22 characters). */
export const newPublicVerificationId = (): string => randomBytes(16).toString("base64url");

export interface VerificationPublicationInput {
  readonly verificationId: string;
  /** The signed-in user, from the session; a user of exactly the session's org. */
  readonly userId: string;
  readonly public: boolean;
  /**
   * Used only when this call makes the verification public (it was not). Default: a fresh one. An
   * id that was ever used is refused by the database (unique).
   */
  readonly publicId?: string;
}

/** The state that stands after the call, and the time of the row it rests on. */
export interface VerificationPublicationState {
  readonly public: boolean;
  readonly publicId: string | null;
  /** Of the verification's latest row; the database clock of the call when it has none. */
  readonly occurredAt: Date;
}

interface Row {
  is_public: boolean;
  public_id: string | null;
  at: string;
}

/**
 * Publishes (`public: true`) or withdraws the public page of a verification of the session's org,
 * with its `verification_events` row in the same transaction. Publishing what is already public
 * and still eligible, or withdrawing what is not public, writes nothing and returns the state that
 * stands. Throws `VerificationPublicationError`.
 */
export async function setVerificationPublication(
  tx: Db,
  r: VerificationPublicationInput,
): Promise<VerificationPublicationState> {
  const publicId = r.public ? (r.publicId ?? newPublicVerificationId()) : null;
  let res: unknown;
  try {
    res = await tx.execute(
      sql`select is_public, public_id,
                 to_char(occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at
            from set_verification_publication(${r.verificationId}::uuid, ${r.userId}::uuid, ${r.public}, ${publicId})`,
    );
  } catch (e) {
    for (let x: unknown = e, depth = 0; x instanceof Error && depth < 8; x = x.cause, depth++) {
      const code = VERIFICATION_PUBLICATION_ERROR_CODES.find((c) => x.message.startsWith(`${c}:`));
      if (code !== undefined)
        throw new VerificationPublicationError(code, x.message.slice(code.length + 1).trim(), {
          cause: e,
        });
    }
    throw e;
  }
  const row = (res as { rows: Row[] }).rows[0];
  if (row === undefined)
    throw new Error("set_verification_publication: the database returned no row");
  return { public: row.is_public, publicId: row.public_id, occurredAt: new Date(row.at) };
}

/** One read of the public page, as signed (ADR-032 §3.6, §3.6a). */
export interface PublicVerificationCheck {
  readonly check: string;
  readonly result: string;
  /** As signed: `YYYY-MM-DDTHH:MM:SS.sssZ`. */
  readonly checkedAt: string;
}

/** §3.6a's allowlist, and nothing else. */
export interface PublicVerification {
  readonly verificationId: string;
  readonly type: string;
  readonly provider: string;
  /** Always `VERIFIED`. */
  readonly verdict: string;
  /** As signed: `YYYY-MM-DDTHH:MM:SS.sssZ`. */
  readonly since: string;
  readonly checks: readonly PublicVerificationCheck[];
  readonly tier: string;
  readonly objectSha256: string;
  readonly signature: { readonly kid: string; readonly jws: string };
  readonly publishedAt: Date;
}

interface PublicRow {
  verification_id: string;
  type: string;
  provider: string;
  verdict: string;
  since: string;
  checks: { check: string; result: string; checked_at: string }[];
  tier: string;
  object_sha256: string;
  kid: string;
  jws: string;
  published_at: string;
}

/**
 * The public page of a public id, or null: unknown, malformed, withdrawn, replaced, no longer
 * eligible and an erased org's are all the same null. Call it with no org in the session.
 */
export async function publicVerification(
  db: Db,
  publicId: string,
): Promise<PublicVerification | null> {
  // Only the length is checked here (ADR-005 §2.11: no branch on the format beyond it). A NUL
  // cannot be sent to PostgreSQL as text at all, so it is the same "nothing" without a query.
  if (publicId.length !== 22 || publicId.includes("\0")) return null;
  const res: unknown = await db.execute(
    sql`select verification_id, type, provider, verdict, since, checks, tier, object_sha256, kid, jws,
               to_char(published_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as published_at
          from public_verification(${publicId})`,
  );
  const row = (res as { rows: PublicRow[] }).rows[0];
  if (row === undefined) return null;
  return {
    verificationId: row.verification_id,
    type: row.type,
    provider: row.provider,
    verdict: row.verdict,
    since: row.since,
    checks: row.checks.map((c) => ({ check: c.check, result: c.result, checkedAt: c.checked_at })),
    tier: row.tier,
    objectSha256: row.object_sha256,
    signature: { kid: row.kid, jws: row.jws },
    publishedAt: new Date(row.published_at),
  };
}

/** The owner's view of a verification's publication (0186): what `public_verification` serves now. */
export interface VerificationPublicationOf {
  /** True exactly when the public read answers `publicId`. */
  readonly public: boolean;
  /** The public id the page answers to, or null when it is not public now. */
  readonly publicId: string | null;
}

/**
 * The publication state of a verification of exactly the session's org, for
 * `GET /v1/verifications/{id}`; null for an unknown id or another org's (an agency's client
 * included). It does not check the credential's agent: call it only for a verification that
 * `verificationOf` returned. A withdrawn, no longer eligible or erased org's verification is
 * `{ public: false, publicId: null }`, as the public read gives no row for it. Call it inside withOrg.
 */
export async function verificationPublicationOf(
  db: Db,
  verificationId: string,
): Promise<VerificationPublicationOf | null> {
  const res: unknown = await db.execute(
    sql`select is_public, public_id from verification_publication_of(${verificationId}::uuid)`,
  );
  const row = (res as { rows: { is_public: boolean; public_id: string | null }[] }).rows[0];
  return row === undefined ? null : { public: row.is_public, publicId: row.public_id };
}

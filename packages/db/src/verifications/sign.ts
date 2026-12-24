import { DrizzleQueryError, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import {
  ReceiptSignRefused,
  type ReceiptSignRefusal,
  ReceiptSignerDbError,
  sqlStateOf,
} from "../receipt-signer.js";

/**
 * The worker's side of verification signing (ADR-032 §3.6; migrations 0159, 0160). Every function
 * here is executable by `levyrail_worker` only and checks the claim itself (`55P03` when it is not
 * a live claim), so these calls run on the worker's connection outside any org; only the read of
 * stored signatures (`listVerificationSignatures`) runs inside `withOrg(db, job.orgId, …)`, where
 * row-level security shows the org's rows (the worker inherits `levyrail_app`'s SELECT).
 *
 * Errors are those of the action receipt signer (receipt-signer.ts), with the same outcomes:
 * - `ReceiptSignRefused`: LRR01 already signed, LRR02 org erased, LRR03 content changed, LRR04 key
 *   unusable; nothing stored.
 * - `VerificationUnsignable` (LRV01): the decided verification can never be signed (no object behind
 *   a VERIFIED or MISMATCH, an external of another form, a payload over its size); nothing stored.
 *   The worker ends its job (`end_verification_sign_job` accepts it) and logs it.
 * - `ReceiptSignerDbError` with a `code`: the database answered; nothing stored. 55P03: the claim is
 *   gone (a doubled call, or the job already ended).
 * - `ReceiptSignerDbError` without a `code`: no answer; the outcome is unknown. Reconcile by a read,
 *   never by a resend (rule 5).
 */

/** The four refusal classes 0160 raises (ADR-018a §2.4; a verification has no drift). */
const REFUSALS: Readonly<Record<string, ReceiptSignRefusal>> = {
  LRR01: "receipt_already_signed",
  LRR02: "receipt_org_erased",
  LRR03: "receipt_content_changed",
  LRR04: "receipt_key_unusable",
};

/** LRV01 of 0160: this verification can never be signed; nothing was stored. */
export class VerificationUnsignable extends Error {
  override readonly name = "VerificationUnsignable";
  readonly refusal = "verification_unsignable" as const;
  constructor() {
    super("verification_unsignable");
  }
}

async function call<T>(fn: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const code = sqlStateOf(err);
    if (code !== undefined && Object.hasOwn(REFUSALS, code)) {
      throw new ReceiptSignRefused(REFUSALS[code] as ReceiptSignRefusal);
    }
    if (code === "LRV01") throw new VerificationUnsignable();
    // The driver's error under drizzle's wrapper carries no parameters.
    const inner = err instanceof DrizzleQueryError ? err.cause : err;
    throw new ReceiptSignerDbError(fn, code, inner);
  }
}

const rowsOf = (r: unknown): Record<string, unknown>[] =>
  (r as { rows: Record<string, unknown>[] }).rows;
const str = (fn: string, v: unknown): string => {
  if (typeof v !== "string") throw new Error(`${fn}: unexpected column type`);
  return v;
};

/** The claim of one verification signing job. */
export interface VerificationSignClaim {
  readonly jobId: string;
  readonly claimToken: string;
}

/** A verification signing job the worker holds. Org and verification come from the job's row. */
export interface VerificationSignJob extends VerificationSignClaim {
  readonly leaseUntil: Date;
  readonly claims: number;
  readonly verificationId: string;
  readonly orgId: string;
}

/**
 * Claims up to `limit` (1–100) due signing jobs for `leaseSeconds` (1–600). Worker only; a job of
 * an erased org is cancelled by the database instead of being handed out.
 */
export const claimVerificationSignJobs = async (
  db: Db,
  limit: number,
  leaseSeconds: number,
): Promise<VerificationSignJob[]> =>
  call("claim_verification_sign_job", async () => {
    const fn = "claim_verification_sign_job";
    const r = await db.execute(
      sql`select * from claim_verification_sign_job(${limit}::int, ${leaseSeconds}::int)`,
    );
    return rowsOf(r).map((j) => {
      const lease =
        j.lease_until instanceof Date ? j.lease_until : new Date(str(fn, j.lease_until));
      return {
        jobId: str(fn, j.job_id),
        claimToken: str(fn, j.claim_token),
        leaseUntil: lease,
        claims: Number(j.claims),
        verificationId: str(fn, j.verification_id),
        orgId: str(fn, j.org_id),
      };
    });
  });

/**
 * `verification_sign_input(job, claim)` (0160): the 17 keys of §3.6 without `iss`, for the holder
 * of a live claim. An erased org raises `ReceiptSignRefused("receipt_org_erased")`; a verification
 * that can never be signed raises `VerificationUnsignable`. It changes
 * nothing, so it is also how the worker asks whether its claim is still live (55P03 when not).
 */
export async function verificationSignInput(
  db: Db,
  claim: VerificationSignClaim,
): Promise<Record<string, unknown>> {
  const r = await call("verification_sign_input", () =>
    db.execute(
      sql`select verification_sign_input(${claim.jobId}::uuid, ${claim.claimToken}::uuid) as p`,
    ),
  );
  const p = rowsOf(r)[0]?.p;
  if (p === null || typeof p !== "object" || Array.isArray(p)) {
    throw new Error("verification_sign_input: not an object");
  }
  return p as Record<string, unknown>;
}

export interface VerificationSignatureInput {
  /** The exact JCS bytes that were signed (ASCII, at most 16 KiB). */
  readonly payload: Uint8Array;
  /** SHA-256 of `payload`. */
  readonly payloadSha256: Uint8Array;
  readonly kid: string;
  /** The 64-byte Ed25519 signature, already checked by the worker against the published key. */
  readonly signature: Uint8Array;
}

/**
 * `record_verification_signature` (0160): stores the signature and ends the job as done, in one
 * statement. A refusal raises `ReceiptSignRefused`; nothing is stored then.
 */
export async function recordVerificationSignature(
  db: Db,
  claim: VerificationSignClaim,
  s: VerificationSignatureInput,
): Promise<void> {
  await call("record_verification_signature", () =>
    db.execute(
      sql`select record_verification_signature(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
            ${Buffer.from(s.payload)}, ${Buffer.from(s.payloadSha256)}, ${s.kid},
            ${Buffer.from(s.signature)})`,
    ),
  );
}

/**
 * `release_verification_sign_job` (0159): gives the job back, claimable again after
 * `retrySeconds` (1–3600). False when the claim was no longer live (nothing changed).
 */
export async function releaseVerificationSignJob(
  db: Db,
  claim: VerificationSignClaim,
  retrySeconds: number,
): Promise<boolean> {
  const r = await call("release_verification_sign_job", () =>
    db.execute(
      sql`select release_verification_sign_job(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
            ${retrySeconds}::int) as ok`,
    ),
  );
  return rowsOf(r)[0]?.ok === true;
}

/**
 * `end_verification_sign_job` (0160): ends the job without a signature (cancelled), only for a
 * reason that holds now: the org is erased (LRR02), a signature is stored (LRR01), or the
 * verification is unsignable (LRV01). Otherwise the database refuses (`ReceiptSignerDbError`,
 * check_violation). False when the claim was no longer live (nothing changed).
 */
export async function endVerificationSignJob(
  db: Db,
  claim: VerificationSignClaim,
): Promise<boolean> {
  const r = await call("end_verification_sign_job", () =>
    db.execute(
      sql`select end_verification_sign_job(${claim.jobId}::uuid, ${claim.claimToken}::uuid) as ok`,
    ),
  );
  return rowsOf(r)[0]?.ok === true;
}

/** One stored signature of a verification: its key and the exact signed bytes. */
export interface StoredVerificationSignature {
  readonly kid: string;
  readonly payload: Uint8Array;
}

/**
 * The stored signatures of verification `id` that row-level security shows to the transaction's
 * org, oldest first. `tx` is `withOrg(db, orgId, …)`. For the worker's read-back after an unknown
 * outcome (rule 5).
 */
export const listVerificationSignatures = async (
  tx: Db,
  id: string,
): Promise<StoredVerificationSignature[]> =>
  call("verification_signatures_read", async () => {
    const r = await tx.execute(sql`select kid, payload from verification_signatures
      where verification_id = ${id}::uuid order by signed_at, kid`);
    return rowsOf(r).map((row) => {
      if (!(row.payload instanceof Uint8Array)) {
        throw new Error("verification_signatures_read: unexpected column type");
      }
      return { kid: str("verification_signatures_read", row.kid), payload: row.payload };
    });
  });

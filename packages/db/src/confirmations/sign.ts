import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import {
  type ClaimedSignJob,
  type SignClaim,
  type SignedBytes,
  bytes,
  claimArgs,
  claimOf,
  signCall,
  signFlag,
  signObject,
  text,
} from "../sign-queue.js";

/** The worker's side of confirmation signing (ADR-034 §3.3); the errors are those of sign-queue.ts. */
export interface ConfirmationSignJob extends ClaimedSignJob {
  readonly confirmationId: string;
}

/** Claims up to `limit` (1–100) due jobs for `leaseSeconds` (1–600). */
export async function claimConfirmationSignJobs(
  db: Db,
  limit: number,
  leaseSeconds: number,
): Promise<ConfirmationSignJob[]> {
  const fn = "claim_confirmation_sign_job";
  const query = sql`select * from claim_confirmation_sign_job(${limit}::int, ${leaseSeconds}::int)`;
  return (await signCall(db, fn, query)).map((r) => ({
    ...claimOf(fn, r),
    confirmationId: text(fn, r["confirmation_id"]),
  }));
}

/** The ten keys of `levyrail.confirmation.v1` without `iss`. It changes nothing: 55P03 when the claim is gone. */
export const confirmationSignInput = (db: Db, c: SignClaim): Promise<Record<string, unknown>> =>
  signObject(
    db,
    "confirmation_sign_input",
    sql`select confirmation_sign_input(${claimArgs(c)}) as p`,
  );

/** Stores the signature and ends the job, in one statement. */
export async function recordConfirmationSignature(
  db: Db,
  c: SignClaim,
  s: SignedBytes,
): Promise<void> {
  const digest = createHash("sha256").update(s.payload).digest();
  await signCall(
    db,
    "record_confirmation_signature",
    sql`select record_confirmation_signature(${claimArgs(c)}, ${Buffer.from(s.payload)}, ${digest}, ${s.kid},
          ${Buffer.from(s.signature)})`,
  );
}

/** Gives the job back for `retrySeconds` (1–3600). False: the claim was gone, nothing changed. */
export const releaseConfirmationSignJob = (
  db: Db,
  c: SignClaim,
  retrySeconds: number,
): Promise<boolean> =>
  signFlag(
    db,
    "release_confirmation_sign_job",
    sql`select release_confirmation_sign_job(${claimArgs(c)}, ${retrySeconds}::int) as ok`,
  );

/** Ends a job whose confirmation is signed or whose org is erased. False: the claim was gone. */
export const endConfirmationSignJob = (db: Db, c: SignClaim): Promise<boolean> =>
  signFlag(
    db,
    "end_confirmation_sign_job",
    sql`select end_confirmation_sign_job(${claimArgs(c)}) as ok`,
  );

/** The stored payloads of one confirmation, for the read after an unknown outcome. In `withOrg`. */
export async function storedConfirmationSignatures(
  tx: Db,
  confirmationId: string,
): Promise<{ readonly kid: string; readonly payload: Uint8Array }[]> {
  const fn = "confirmation_signatures_read";
  const query = sql`select kid, payload from confirmation_signatures where confirmation_id = ${confirmationId}::uuid`;
  return (await signCall(tx, fn, query)).map((r) => ({
    kid: text(fn, r["kid"]),
    payload: bytes(fn, r["payload"]),
  }));
}

import { type SQL, sql } from "drizzle-orm";
import type { Db } from "./db.js";
import type { EVIDENCE_PACK_AUDIENCES } from "./schema.js";
import {
  type ClaimedSignJob,
  type SignClaim,
  type SignedBytes,
  bytes,
  claimArgs,
  claimOf,
  compactJws,
  instant,
  signCall,
  signFlag,
  signObject,
  text,
} from "./sign-queue.js";

/** The signed lists of an evidence pack (ADR-034 §4.2); the errors are those of sign-queue.ts. */
export type EvidencePackAudience = (typeof EVIDENCE_PACK_AUDIENCES)[number];
export type EvidencePackKind = "action" | "verification";
export interface EvidencePackOf {
  readonly kind: EvidencePackKind;
  readonly receiptId: string;
  readonly audience: EvidencePackAudience;
}
export interface EvidencePackSignJob extends ClaimedSignJob, EvidencePackOf {}
/** What the worker built: `manifest.json`'s bytes and, when the list names it, the PDF's. */
export interface EvidencePackList {
  readonly manifest: Uint8Array;
  readonly summaryPdf: Uint8Array | null;
}

const kindOf = (fn: string, v: unknown): EvidencePackKind => {
  if (v !== "action" && v !== "verification") throw new Error(`${fn}: unexpected kind`);
  return v;
};
const audienceOf = (fn: string, v: unknown): EvidencePackAudience => {
  if (v !== "private" && v !== "private_withheld" && v !== "public")
    throw new Error(`${fn}: unexpected audience`);
  return v;
};
const listArgs = (l: EvidencePackList): SQL =>
  sql`${Buffer.from(l.manifest)}::bytea, ${l.summaryPdf === null ? null : Buffer.from(l.summaryPdf)}::bytea`;

/** Claims up to `limit` (1–100) due jobs for `leaseSeconds` (1–600); one per receipt and audience. */
export async function claimEvidencePackSignJobs(
  db: Db,
  limit: number,
  leaseSeconds: number,
): Promise<EvidencePackSignJob[]> {
  const fn = "claim_evidence_pack_sign_job";
  const query = sql`select * from claim_evidence_pack_sign_job(${limit}::int, ${leaseSeconds}::int)`;
  return (await signCall(db, fn, query)).map((r) => ({
    ...claimOf(fn, r),
    kind: kindOf(fn, r["receipt_kind"]),
    receiptId: text(fn, r["receipt_id"]),
    audience: audienceOf(fn, r["audience"]),
  }));
}

/** The payload of `levyrail.evidence_pack.v1` without `iss` for this list; a malformed list is refused. */
export const evidencePackSignInput = (
  db: Db,
  c: SignClaim,
  l: EvidencePackList,
): Promise<Record<string, unknown>> =>
  signObject(
    db,
    "evidence_pack_sign_input",
    sql`select evidence_pack_sign_input(${claimArgs(c)}, ${listArgs(l)}) as p`,
  );

/** Stores the list and ends the job. False: the latest list was this one already, by this key. */
export const recordEvidencePack = (
  db: Db,
  c: SignClaim,
  l: EvidencePackList,
  s: SignedBytes,
): Promise<boolean> =>
  signFlag(
    db,
    "record_evidence_pack",
    sql`select record_evidence_pack(${claimArgs(c)}, ${listArgs(l)}, ${Buffer.from(s.payload)}, ${s.kid},
          ${Buffer.from(s.signature)}) as ok`,
  );

/** Gives the job back for `retrySeconds` (1–3600). False: the claim was gone, nothing changed. */
export const releaseEvidencePackSignJob = (
  db: Db,
  c: SignClaim,
  retrySeconds: number,
): Promise<boolean> =>
  signFlag(
    db,
    "release_evidence_pack_sign_job",
    sql`select release_evidence_pack_sign_job(${claimArgs(c)}, ${retrySeconds}::int) as ok`,
  );

/** Ends a job of an erased org, or of a public list that is no longer public. False: the claim was gone. */
export const endEvidencePackSignJob = (db: Db, c: SignClaim): Promise<boolean> =>
  signFlag(
    db,
    "end_evidence_pack_sign_job",
    sql`select end_evidence_pack_sign_job(${claimArgs(c)}) as ok`,
  );

/**
 * For the pack route, when the rows are no longer those of the stored list, or there is none: queues the
 * lists of a receipt of the session's own org. False, and nothing queued: no such receipt, one whose list
 * is never signed (0177), an erased org, or a list signed in the last minute.
 */
export const requestEvidencePack = (
  tx: Db,
  kind: EvidencePackKind,
  receiptId: string,
): Promise<boolean> =>
  signFlag(
    tx,
    "request_evidence_pack",
    sql`select request_evidence_pack(${kind}, ${receiptId}::uuid) as ok`,
  );

export interface StoredEvidencePack extends EvidencePackList, SignedBytes {
  /** The compact JWS: `manifest.jws`'s exact bytes. */
  readonly jws: string;
  readonly signedAt: Date;
  /**
   * A change since this list waits to be built. The pack then serves neither this signature nor this PDF
   * (§4.3), even when every other file is the same: a withdrawn publication changes only the PDF.
   */
  readonly pending: boolean;
}

/**
 * The latest signed list of a receipt of the session's own org, or null. The caller chooses the
 * audience: `private` names the hashes of the snapshot files (§4.1).
 */
export async function latestEvidencePack(
  tx: Db,
  q: EvidencePackOf,
): Promise<StoredEvidencePack | null> {
  const fn = "evidence_packs_read";
  const receipt = q.kind === "action" ? sql`action_id` : sql`verification_id`;
  const [r] = await signCall(
    tx,
    fn,
    sql`select manifest, summary_pdf, kid, payload, signature, signed_at,
               evidence_pack_pending(${q.kind}, ${q.receiptId}::uuid, ${q.audience}) as pending
          from evidence_packs
         where ${receipt} = ${q.receiptId}::uuid and audience = ${q.audience} and org_id = app_current_org_id()
         order by seq desc limit 1`,
  );
  if (r === undefined) return null;
  const signed = {
    kid: text(fn, r["kid"]),
    payload: bytes(fn, r["payload"]),
    signature: bytes(fn, r["signature"]),
  };
  return {
    ...signed,
    manifest: bytes(fn, r["manifest"]),
    summaryPdf: r["summary_pdf"] === null ? null : bytes(fn, r["summary_pdf"]),
    jws: compactJws("levyrail-pack+jws", signed),
    signedAt: instant(fn, r["signed_at"]),
    pending: r["pending"] !== false,
  };
}

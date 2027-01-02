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

/** The org of the session, whose rows alone a pack holds. A session without one is an error. */
export async function sessionOrgId(tx: Db): Promise<string> {
  const fn = "session_org_id";
  const [row] = await signCall(tx, fn, sql`select app_current_org_id()::text as org`);
  if (row === undefined || row["org"] === null) throw new Error("evidence pack: the session has no org"); // prettier-ignore
  return text(fn, row["org"]);
}

/** The signed parts of a pack: exactly the ones the writer asks a list of this audience to name. */
export interface EvidencePackSignatures {
  /**
   * The public view of this receipt may hold no signature, since it names the owner's host (ADR-037 §4) or
   * is a verification's: the lists below are then empty.
   */
  readonly withheld: boolean;
  /** The receipt's compact JWS: newest version first, then oldest signature first (ADR-018 §2). */
  readonly receipt: readonly string[];
  /** Each confirmation or withdrawal that is signed, by id, its JWS oldest first (§3.3). */
  readonly confirmations: readonly {
    readonly id: string;
    readonly signatures: readonly string[];
  }[];
  /** The keys these JWS name, sorted, each once. */
  readonly kids: readonly string[];
  /** The newest time one of them was signed; null when there is none. */
  readonly newest: Date | null;
}

/**
 * Whether the public view of an action of the session's org may hold its signatures, and so their anchors
 * (ADR-037 §4). False for an action that the session does not see.
 */
export const receiptSignaturesPublic = (tx: Db, actionId: string): Promise<boolean> =>
  signFlag(
    tx,
    "receipt_signatures_public",
    sql`select receipt_signatures_public(${actionId}::uuid) as ok`,
  );

/**
 * Reads them for a receipt of the session's own org (another org's has none). The worker and the pack
 * route both use this read, each inside its `withOrgSnapshot` with the receipt, so that the same rows
 * give the same files. Whether the receipt is public is the caller's question (§4.1).
 */
export async function evidencePackSignatures(
  tx: Db,
  q: EvidencePackOf,
): Promise<EvidencePackSignatures> {
  const fn = "evidence_pack_signatures_read";
  const id = sql`${q.receiptId}::uuid`;
  const none = { receipt: [], confirmations: [], kids: [], newest: null };
  if (q.audience === "public") {
    // Only an action's receipt has a rule for what its public view shows: a verification's is withheld, as
    // the writer's own answer for one is not "yes" (0178), until its publication has a rule here.
    if (q.kind !== "action") return { withheld: true, ...none };
    if (!(await receiptSignaturesPublic(tx, q.receiptId))) return { withheld: true, ...none };
  }
  const own = await signCall(
    tx,
    fn,
    q.kind === "action"
      ? sql`select null as confirmation, kid, payload, signature, signed_at from receipt_signatures
             where action_id = ${id} and org_id = app_current_org_id()
             order by receipt_version desc, signed_at, kid`
      : sql`select null as confirmation, kid, payload, signature, signed_at from verification_signatures
             where verification_id = ${id} and org_id = app_current_org_id() order by signed_at, kid`,
  );
  const receipt = q.kind === "action" ? sql`c.action_id` : sql`c.verification_id`;
  const theirs = await signCall(
    tx,
    fn,
    sql`select c.id as confirmation, s.kid, s.payload, s.signature, s.signed_at
            from receipt_confirmations c join confirmation_signatures s on s.confirmation_id = c.id
           where ${receipt} = ${id} and c.org_id = app_current_org_id() order by c.id, s.signed_at, s.kid`,
  );
  const mine: string[] = [];
  const confirmations = new Map<string, string[]>();
  const kids = new Set<string>();
  let newest: Date | null = null;
  for (const r of [...own, ...theirs]) {
    const signed = {
      kid: text(fn, r["kid"]),
      payload: bytes(fn, r["payload"]),
      signature: bytes(fn, r["signature"]),
    };
    kids.add(signed.kid);
    const at = instant(fn, r["signed_at"]);
    if (newest === null || at > newest) newest = at;
    if (r["confirmation"] === null) {
      const typ = q.kind === "action" ? "levyrail-receipt+jws" : "levyrail-verification+jws";
      mine.push(compactJws(typ, signed));
      continue;
    }
    const c = text(fn, r["confirmation"]);
    const list = confirmations.get(c) ?? [];
    list.push(compactJws("levyrail-confirmation+jws", signed));
    confirmations.set(c, list);
  }
  return {
    withheld: false,
    receipt: mine,
    confirmations: [...confirmations].map(([c, signatures]) => ({ id: c, signatures })),
    kids: [...kids].sort(),
    newest,
  };
}

/**
 * The public id of an action's receipt while it is published, in the session's own org; null otherwise.
 * It is a bearer link: never log it. The rule is that of its page, and of the writer (0178).
 */
export async function publishedReceiptId(tx: Db, actionId: string): Promise<string | null> {
  const fn = "published_receipt_id";
  // public_receipt_action (0097) also asks that the id is the latest row's and the receipt publishable now.
  const [row] = await signCall(
    tx,
    fn,
    sql`select p.public_id from receipt_publications p, public_receipt_action(p.public_id) a
         where p.action_id = ${actionId}::uuid and p.org_id = app_current_org_id() and a.action_id = p.action_id`,
  );
  return row === undefined || row["public_id"] === null ? null : text(fn, row["public_id"]);
}

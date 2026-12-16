import { sql } from "drizzle-orm";
import type { ClaimRef } from "./actions/transitions.js";
import type { Db } from "./db.js";

/**
 * The worker's side of receipt signing (ADR-018a §2.4, §2.5). Each call runs as `levyrail_worker`
 * inside `withOrg(db, job.orgId, …)` (READ COMMITTED, the org of the claimed job), never as the API:
 * the three database functions are executable by `levyrail_worker` only. The key never reaches the
 * database; only the payload's bytes, their hash, the `kid` and the 64-byte signature do.
 */

/** The five refusal classes of ADR-018a §2.4, one fixed SQLSTATE each (0117). */
export type ReceiptSignRefusal =
  | "receipt_already_signed"
  | "receipt_org_erased"
  | "receipt_content_changed"
  | "receipt_key_unusable"
  | "receipt_drift";

const REFUSALS: Readonly<Record<string, ReceiptSignRefusal>> = {
  LRR01: "receipt_already_signed",
  LRR02: "receipt_org_erased",
  LRR03: "receipt_content_changed",
  LRR04: "receipt_key_unusable",
  LRR05: "receipt_drift",
};

/**
 * A refusal of one of the five classes: the database answered and rolled the statement back, so
 * nothing was stored. The worker acts on `refusal` (ADR-018a §2.4): already signed and erased end
 * the job as done, content changed ends it without a signature, key unusable turns signing off and
 * defers the job, drift is held for manual review. Any other error is rethrown unchanged.
 */
export class ReceiptSignRefused extends Error {
  override readonly name = "ReceiptSignRefused";
  constructor(readonly refusal: ReceiptSignRefusal) {
    super(refusal);
  }
}

/** The SQLSTATE of a database error, on the error itself or on drizzle's wrapper's `cause`. */
function sqlState(err: unknown): string | undefined {
  for (const e of [err, (err as { cause?: unknown } | null)?.cause]) {
    const c = (e as { code?: unknown } | null)?.code;
    if (typeof c === "string") return c;
  }
  return undefined;
}

async function mapRefusal<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const refusal = REFUSALS[sqlState(err) ?? ""];
    if (refusal !== undefined) throw new ReceiptSignRefused(refusal);
    throw err;
  }
}

/**
 * `receipt_sign_input(job, claim)` (0116): the allowlisted fields of ADR-018 §2 for the claimed
 * job's action, every time already in its payload form, without `iss` and `receipt_version` (the
 * worker adds both). An erased org raises `ReceiptSignRefused("receipt_org_erased")`.
 */
export async function receiptSignInput(tx: Db, claim: ClaimRef): Promise<Record<string, unknown>> {
  const r = await mapRefusal(() =>
    tx.execute(
      sql`select receipt_sign_input(${claim.jobId}::uuid, ${claim.claimToken}::uuid) as p`,
    ),
  );
  const p = (r as { rows: { p: unknown }[] }).rows[0]?.p;
  if (p === null || typeof p !== "object" || Array.isArray(p)) {
    throw new Error("receipt_sign_input: not an object");
  }
  return p as Record<string, unknown>;
}

export interface ReceiptSignatureInput {
  /** The exact JCS bytes that were signed (ASCII, at most 16 KiB). */
  readonly payload: Uint8Array;
  /** SHA-256 of `payload`. */
  readonly payloadSha256: Uint8Array;
  readonly kid: string;
  /** The 64-byte Ed25519 signature, already verified by the worker against the published key. */
  readonly signature: Uint8Array;
  /** The claim check's time; the key's usability is checked at the statement time. */
  readonly now: Date;
}

/**
 * `record_receipt_signature` (0117): stores the signature and ends the job as done, in the caller's
 * transaction; returns the stored `receipt_version`. A refusal of the five classes raises
 * `ReceiptSignRefused`; nothing is stored then. Call it in READ COMMITTED (`withOrg`): the
 * function refuses any other isolation level.
 */
export async function recordReceiptSignature(
  tx: Db,
  claim: ClaimRef,
  s: ReceiptSignatureInput,
): Promise<number> {
  const r = await mapRefusal(() =>
    tx.execute(
      sql`select record_receipt_signature(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
            ${Buffer.from(s.payload)}, ${Buffer.from(s.payloadSha256)}, ${s.kid},
            ${Buffer.from(s.signature)}, ${s.now.toISOString()}::timestamptz) as v`,
    ),
  );
  const v = (r as { rows: { v: unknown }[] }).rows[0]?.v;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) {
    throw new Error("record_receipt_signature: no version returned");
  }
  return v;
}

/**
 * `defer_job(job, claim, run_after)` (0115): a claimed signing job goes back to queued with a later
 * `run_after` (`"deferred"`), or ends as done when a job of the same kind is already queued for the
 * action (`"done"`: the queued one covers it). Used while signing is off (ADR-018a §2.2, §2.5);
 * a signing job is never cancelled.
 */
export async function deferSigningJob(
  tx: Db,
  claim: ClaimRef,
  runAfter: Date,
): Promise<"deferred" | "done"> {
  const r = await tx.execute(
    sql`select defer_job(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
          ${runAfter.toISOString()}::timestamptz) as o`,
  );
  const o = (r as { rows: { o: unknown }[] }).rows[0]?.o;
  if (o !== "deferred" && o !== "done") throw new Error("defer_job: unexpected result");
  return o;
}

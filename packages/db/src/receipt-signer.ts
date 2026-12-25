import { DrizzleQueryError, sql } from "drizzle-orm";
import type { ClaimRef } from "./actions/transitions.js";
import type { Db } from "./db.js";

/**
 * The worker's side of receipt signing (ADR-018a §2.4, §2.5). Each call must be made as
 * `levyrail_worker` inside `withOrg(db, job.orgId, …)` (READ COMMITTED, the org of the claimed job),
 * never by the API: the three database functions are executable by `levyrail_worker` only. The key
 * never reaches the database; only the payload's bytes, their hash, the `kid` and the 64-byte
 * signature do.
 *
 * Outcomes for the caller (rule 5):
 * - `ReceiptSignRefused`: one of the five classes; nothing stored.
 * - `ReceiptSignerDbError` with a `code` (a SQLSTATE): the database answered; nothing stored. 55P03
 *   (`lock_not_available`, from the claim check) means the claim is gone (a doubled call, or the
 *   job is already done), at the input read as at the record: the worker leaves the job
 *   (`unknown_left`, #2358) and never calls again; whatever is stored is read back.
 * - Anything else out of the enclosing transaction, with no SQLSTATE (a lost connection, above all
 *   a failed COMMIT of `withOrg`, which never passes through these wrappers): the outcome is
 *   unknown. Reconcile by a read of `receipt_signatures`, never by a resend.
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
 * A refusal of one of the five classes: the database answered and nothing was stored. The
 * statement failed, so the caller's transaction is aborted (25P02): end or defer the job in a NEW
 * `withOrg` transaction, never in the same one. The worker acts on `refusal` (ADR-018a §2.4):
 * already signed and erased end the job as done; content changed and drift end it without a
 * signature (drift is also logged as `receipt_drift`); key unusable turns signing off and defers
 * the job.
 */
export class ReceiptSignRefused extends Error {
  override readonly name = "ReceiptSignRefused";
  constructor(readonly refusal: ReceiptSignRefusal) {
    super(refusal);
  }
}

/**
 * Any other failure of a signing call, with a fixed message: drizzle's own error embeds the query's
 * parameters (the claim token, the payload), which must not reach a log. `code` is the SQLSTATE
 * when the database answered (nothing committed by this statement); `undefined` when no SQLSTATE
 * came back (a socket error such as ECONNRESET: see the outcomes above). `cause` is the driver's
 * error.
 */
export class ReceiptSignerDbError extends Error {
  override readonly name = "ReceiptSignerDbError";
  constructor(
    fn: string,
    readonly code: string | undefined,
    cause: unknown,
  ) {
    super(`${fn} failed`, { cause });
  }
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
/**
 * A Node errno of five characters (EPIPE, EPERM, EBUSY, E2BIG): no SQLSTATE class starts with `E`.
 */
const ERRNO = /^E[0-9A-Z]{4}$/;

/**
 * The SQLSTATE of a database error, anywhere on its `cause` chain (drizzle wraps pg's error). Only
 * five digits or capital letters count, and never a Node errno (`E` and four more): a socket
 * error's `code` (ECONNRESET, EPIPE, ETIMEDOUT) is no answer from the database. A lost answer must
 * be read back, never taken as a refusal.
 */
export function sqlStateOf(err: unknown): string | undefined {
  let e: unknown = err;
  for (let i = 0; i < 8 && e !== null && typeof e === "object"; i++) {
    const c = (e as { code?: unknown }).code;
    if (typeof c === "string" && SQLSTATE.test(c) && !ERRNO.test(c)) return c;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

async function mapRefusal<T>(fn: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const code = sqlStateOf(err);
    if (code !== undefined && Object.hasOwn(REFUSALS, code)) {
      throw new ReceiptSignRefused(REFUSALS[code] as ReceiptSignRefusal);
    }
    // The driver's error under drizzle's wrapper carries no parameters.
    const inner = err instanceof DrizzleQueryError ? err.cause : err;
    throw new ReceiptSignerDbError(fn, code, inner);
  }
}

/**
 * `receipt_sign_input(job, claim)` (0116): the allowlisted fields of ADR-018 §2 for the claimed
 * job's action, every time already in its payload form, without `iss` and `receipt_version` (the
 * worker adds both). An erased org raises `ReceiptSignRefused("receipt_org_erased")`.
 */
export async function receiptSignInput(tx: Db, claim: ClaimRef): Promise<Record<string, unknown>> {
  const r = await mapRefusal("receipt_sign_input", () =>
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
  const at = s.now.toISOString();
  const r = await mapRefusal("record_receipt_signature", () =>
    tx.execute(
      sql`select record_receipt_signature(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
            ${Buffer.from(s.payload)}, ${Buffer.from(s.payloadSha256)}, ${s.kid},
            ${Buffer.from(s.signature)}, ${at}::timestamptz) as v`,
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
  const at = runAfter.toISOString();
  const r = await mapRefusal("defer_job", () =>
    tx.execute(
      sql`select defer_job(${claim.jobId}::uuid, ${claim.claimToken}::uuid,
          ${at}::timestamptz) as o`,
    ),
  );
  const o = (r as { rows: { o: unknown }[] }).rows[0]?.o;
  if (o !== "deferred" && o !== "done") throw new Error("defer_job: unexpected result");
  return o;
}

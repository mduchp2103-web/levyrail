import { DrizzleQueryError, type SQL, sql } from "drizzle-orm";
import type { Db } from "./db.js";
import {
  ReceiptSignRefused,
  type ReceiptSignRefusal,
  ReceiptSignerDbError,
  sqlStateOf,
} from "./receipt-signer.js";

/**
 * What the two signing queues of ADR-034 (confirmations, evidence packs) share on the worker's side.
 * Their functions are executable by `levyrail_worker` only and check the claim themselves, so the calls
 * run on the worker's connection outside any org. Errors are those of the receipt signer:
 * - `ReceiptSignRefused`: LRR01 already signed, LRR02 org erased, LRR03 content changed, LRR04 key
 *   unusable; nothing stored.
 * - `ReceiptSignerDbError` with a `code`: the database answered; nothing stored. 55P03: the claim is gone.
 * - `ReceiptSignerDbError` without a `code`: no answer from the database, whatever was thrown; the outcome
 *   counts as unknown. Reconcile by a read, never by a resend (rule 5).
 */
const REFUSALS: Readonly<Record<string, ReceiptSignRefusal>> = {
  LRR01: "receipt_already_signed",
  LRR02: "receipt_org_erased",
  LRR03: "receipt_content_changed",
  LRR04: "receipt_key_unusable",
};

/** Runs `query` and gives its rows, with the errors above: none carries a parameter. */
export async function signCall(
  db: Db,
  fn: string,
  query: SQL,
): Promise<readonly Record<string, unknown>[]> {
  try {
    return ((await db.execute(query)) as { rows: Record<string, unknown>[] }).rows;
  } catch (err) {
    const code = sqlStateOf(err);
    if (code !== undefined && Object.hasOwn(REFUSALS, code))
      throw new ReceiptSignRefused(REFUSALS[code] as ReceiptSignRefusal);
    throw new ReceiptSignerDbError(fn, code, err instanceof DrizzleQueryError ? err.cause : err);
  }
}

export const text = (fn: string, v: unknown): string => {
  if (typeof v !== "string") throw new Error(`${fn}: unexpected column type`);
  return v;
};
export const instant = (fn: string, v: unknown): Date => {
  const d = v instanceof Date ? v : new Date(text(fn, v));
  if (Number.isNaN(d.getTime())) throw new Error(`${fn}: unexpected column type`);
  return d;
};
export const bytes = (fn: string, v: unknown): Uint8Array => {
  if (!(v instanceof Uint8Array)) throw new Error(`${fn}: unexpected column type`);
  return v;
};

/** The claim of one signing job. */
export interface SignClaim {
  readonly jobId: string;
  readonly claimToken: string;
}
/** A signing job the worker holds; its org comes from the job's row. */
export interface ClaimedSignJob extends SignClaim {
  readonly leaseUntil: Date;
  readonly claims: number;
  readonly orgId: string;
}
const count = (fn: string, v: unknown): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v))
    throw new Error(`${fn}: unexpected answer`);
  return v;
};
export const claimOf = (fn: string, r: Record<string, unknown>): ClaimedSignJob => ({
  jobId: text(fn, r["job_id"]),
  claimToken: text(fn, r["claim_token"]),
  leaseUntil: instant(fn, r["lease_until"]),
  claims: count(fn, r["claims"]),
  orgId: text(fn, r["org_id"]),
});
export const claimArgs = (c: SignClaim): SQL => sql`${c.jobId}::uuid, ${c.claimToken}::uuid`;

/** A `select <boolean function> as ok`. Any other answer is an error: "no" may mean a claim that is gone. */
export const signFlag = async (db: Db, fn: string, query: SQL): Promise<boolean> => {
  const ok = (await signCall(db, fn, query))[0]?.["ok"];
  if (typeof ok !== "boolean") throw new Error(`${fn}: unexpected answer`);
  return ok;
};

/** The payload object a builder answers with. */
export const signObject = async (
  db: Db,
  fn: string,
  query: SQL,
): Promise<Record<string, unknown>> => {
  const p = (await signCall(db, fn, query))[0]?.["p"];
  if (p === null || typeof p !== "object" || Array.isArray(p))
    throw new Error(`${fn}: not an object`);
  return p as Record<string, unknown>;
};

/** What the worker signed: the exact JCS bytes, the key's `kid` and the 64-byte Ed25519 signature. */
export interface SignedBytes {
  readonly payload: Uint8Array;
  readonly kid: string;
  readonly signature: Uint8Array;
}

const b64u = (b: Uint8Array): string => Buffer.from(b).toString("base64url");
/**
 * The compact JWS of a stored signature. RFC 8785 sorts the members, so the literal is the canonical
 * header; a `kid` is `lr-<yyyymm>-<8 hex>` (0114), with no character JSON would escape.
 */
export const compactJws = (typ: string, s: SignedBytes): string =>
  `${b64u(Buffer.from(`{"alg":"EdDSA","kid":"${s.kid}","typ":"${typ}"}`, "utf8"))}.${b64u(s.payload)}.${b64u(s.signature)}`;

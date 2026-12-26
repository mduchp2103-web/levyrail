import { asc, desc, eq, sql } from "drizzle-orm";
import type { Db } from "./db.js";
import { receiptSignatures } from "./schema.js";

/**
 * One stored signature of an action's receipt (ADR-018 §2, ADR-018a §2.4). The API rebuilds the
 * compact JWS from `kid`, `payload` and `signature`; `receiptVersion` and `signedAt` beside it are
 * labels, not part of what was signed.
 */
export interface ReceiptSignatureRow {
  readonly receiptVersion: number;
  readonly kid: string;
  /** The exact JCS bytes that were signed. */
  readonly payload: Uint8Array;
  /** The 64-byte Ed25519 signature. */
  readonly signature: Uint8Array;
  /** When Levyrail recorded it; not part of the signature. */
  readonly signedAt: Date;
}

/**
 * The signatures of ONE action, newest version first, then oldest `signed_at` first (ADR-018 §2),
 * then `kid`. Never a list without an action id (C4 point 6). Call it inside the org's own
 * `withOrgSnapshot` read, for both receipts (after `findPublicReceiptAction` for the public one),
 * together with `receiptUnsignedReason` and the receipt body: under `withOrg` (READ COMMITTED) a
 * signature committed between the reads would pair an old list with a reason about newer rows.
 * Row-level security limits it to that org, so another org's action gives `[]`.
 */
export async function listReceiptSignatures(
  db: Db,
  actionId: string,
): Promise<readonly ReceiptSignatureRow[]> {
  return db
    .select({
      receiptVersion: receiptSignatures.receiptVersion,
      kid: receiptSignatures.kid,
      payload: receiptSignatures.payload,
      signature: receiptSignatures.signature,
      signedAt: receiptSignatures.signedAt,
    })
    .from(receiptSignatures)
    .where(eq(receiptSignatures.actionId, actionId))
    .orderBy(
      desc(receiptSignatures.receiptVersion),
      asc(receiptSignatures.signedAt),
      asc(receiptSignatures.kid),
    );
}

/**
 * ADR-018 §2 and §7 (amended #1388): why the current content is not signed. `test_network` (a
 * contract value, `planned`) is not returned yet: it comes with the x402 test-network PR.
 */
export type ReceiptUnsignedReason =
  "sandbox" | "held_for_review" | "before_signing_started" | "not_signed_yet";

const REASONS: readonly string[] = [
  "sandbox",
  "held_for_review",
  "before_signing_started",
  "not_signed_yet",
] satisfies readonly ReceiptUnsignedReason[];

/**
 * `null` when the action's current content is signed, else the reason (migration 0119,
 * `receipt_unsigned_reason`). `issuer` is the API's `LEVYRAIL_RECEIPT_ISSUER`; without one the
 * API serves neither `signatures` nor `unsigned_reason`, so do not call this then. Call it in the
 * same `withOrgSnapshot` read as `listReceiptSignatures`. An action the session cannot see is
 * refused (P0002); an erased org's action is refused (LRR02). Do not call it for an erased org's
 * private receipt (`erased_at` set): that receipt carries neither `signatures` nor
 * `unsigned_reason`, and an LRR02 inside its read would fail the whole read.
 *
 * Content that moved with a newer `basis` reads `not_signed_yet` even while only a
 * `receipt_resign` job is pending, which the writer would refuse as drift (LRR05): the change
 * that moved the content queued its own `receipt_sign` job (0115), and that job signs it as the
 * next version (C4 nit on #1443).
 */
export async function receiptUnsignedReason(
  db: Db,
  actionId: string,
  issuer: string,
): Promise<ReceiptUnsignedReason | null> {
  const res: unknown = await db.execute(
    sql`select receipt_unsigned_reason(${actionId}::uuid, ${issuer}) as reason`,
  );
  const rows = (res as { rows: { reason: string | null }[] }).rows;
  const [row] = rows;
  if (rows.length !== 1 || row === undefined) {
    throw new Error(`receipt_unsigned_reason: expected one row, got ${String(rows.length)}`);
  }
  const { reason } = row;
  if (reason !== null && !REASONS.includes(reason)) {
    throw new Error(`receipt_unsigned_reason: unexpected value ${reason}`);
  }
  return reason as ReceiptUnsignedReason | null;
}

/**
 * The `target.host` the receipt payload builder gives one action now (0191, ADR-018a §2.5): a
 * public host, or null (no public host, no site, another org's action, an erased org). For the
 * private receipt of an action that has no signed payload yet (R10-F2).
 */
export async function receiptTargetHost(db: Db, actionId: string): Promise<string | null> {
  const res: unknown = await db.execute(sql`select receipt_target_host(${actionId}::uuid) as host`);
  const [row] = (res as { rows: { host: string | null }[] }).rows;
  return row?.host ?? null;
}

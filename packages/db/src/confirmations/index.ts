import { DrizzleQueryError, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { sqlStateOf } from "../receipt-signer.js";

/**
 * Confirmations of a receipt (ADR-034 §3, migrations 0164 and 0165): the TypeScript side of the
 * database functions. They run inside `withOrg(db, orgId, …)` with the org of the session, never of
 * the request (rule 2). A refusal is an outcome, not an error, and stored nothing.
 */
export type ConfirmationReceiptKind = "action" | "verification";

/** Why an agency's confirmation or withdrawal was refused, in the order of ADR-034 §3.2. */
export const AGENCY_CONFIRMATION_REFUSALS = [
  "insufficient_role",
  "not_agency_member",
  "not_found",
  "not_confirmable",
  "already_confirmed",
  "not_withdrawable",
] as const;
export type AgencyConfirmationRefusal = (typeof AGENCY_CONFIRMATION_REFUSALS)[number];

export type AgencyConfirmationResult =
  | {
      readonly outcome: "recorded";
      readonly confirmationId: string;
      readonly receiptVersion: number;
      readonly confirmedAt: Date;
    }
  | { readonly outcome: AgencyConfirmationRefusal };

/** The database refused or did not answer. Its own text, which can hold a row, is not kept. */
export class ConfirmationDbError extends Error {
  override readonly name = "ConfirmationDbError";
  /** `code` undefined: no answer came back; the outcome is unknown. */
  constructor(
    fn: string,
    readonly code: string | undefined,
  ) {
    super(`${fn} failed`);
  }
}

/**
 * Records that the agency person `userId` confirms the current version of the receipt or, with
 * `withdraws`, takes that confirmation back. The row and its event commit with `tx`.
 */
export async function confirmReceiptAsAgency(
  tx: Db,
  i: {
    readonly userId: string;
    readonly kind: ConfirmationReceiptKind;
    readonly receiptId: string;
    readonly withdraws: string | null;
  },
): Promise<AgencyConfirmationResult> {
  const fn = "confirm_receipt_as_agency";
  let rows: Record<string, unknown>[];
  try {
    const r = await tx.execute(sql`select outcome, confirmation_id, receipt_version, confirmed_at
      from confirm_receipt_as_agency(${i.userId}::uuid, ${i.kind}, ${i.receiptId}::uuid, ${i.withdraws}::uuid)`);
    rows = (r as unknown as { rows: Record<string, unknown>[] }).rows;
  } catch (err) {
    if (err instanceof DrizzleQueryError || sqlStateOf(err) !== undefined)
      throw new ConfirmationDbError(fn, sqlStateOf(err));
    throw err;
  }
  const [row] = rows;
  const refusal = AGENCY_CONFIRMATION_REFUSALS.find((x) => x === row?.["outcome"]);
  if (refusal !== undefined) return { outcome: refusal };
  const id = row?.["confirmation_id"];
  const version = row?.["receipt_version"];
  const at = row?.["confirmed_at"];
  const confirmedAt = at instanceof Date ? at : new Date(typeof at === "string" ? at : Number.NaN);
  if (
    row?.["outcome"] !== "recorded" ||
    typeof id !== "string" ||
    typeof version !== "number" ||
    Number.isNaN(confirmedAt.getTime())
  )
    throw new Error(`${fn}: unexpected answer`);
  return { outcome: "recorded", confirmationId: id, receiptVersion: version, confirmedAt };
}

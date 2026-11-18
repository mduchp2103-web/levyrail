import { eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { payoutItems, payouts } from "../schema.js";
import { type RecordResult, allOf, insertOnce } from "./record.js";

export type PayoutInput = typeof payouts.$inferInsert;
export type Payout = typeof payouts.$inferSelect;
export type PayoutItem = typeof payoutItems.$inferSelect;

/** Records one payout state once per (org, provider, payout_ref, kind). */
export const recordPayout = (db: Db, p: PayoutInput): Promise<RecordResult<Payout>> =>
  insertOnce(
    db,
    payouts,
    p,
    allOf(
      eq(payouts.orgId, p.orgId),
      eq(payouts.provider, p.provider),
      eq(payouts.payoutRef, p.payoutRef),
      eq(payouts.kind, p.kind),
    ),
  );

/**
 * Puts settlements into a payout. Natural key: the settlement (it belongs to at most one payout),
 * so the same settlement sent again for the same payout is `duplicate`, for another payout `conflict`.
 */
export async function addPayoutItems(
  db: Db,
  orgId: string,
  payoutId: string,
  settlementIds: readonly string[],
): Promise<RecordResult<PayoutItem>[]> {
  const out: RecordResult<PayoutItem>[] = [];
  for (const settlementId of settlementIds) {
    out.push(
      await insertOnce(
        db,
        payoutItems,
        { orgId, payoutId, settlementId },
        allOf(eq(payoutItems.settlementId, settlementId)),
      ),
    );
  }
  return out;
}

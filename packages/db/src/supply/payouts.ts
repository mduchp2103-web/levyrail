import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { payoutItems, payouts } from "../schema.js";
import { type RecordResult, allOf, differences, insertOnce } from "./record.js";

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

/** The provider/payout_ref of a payout that has not failed and already holds the settlement. */
async function activePayoutOf(db: Db, settlementId: string): Promise<PayoutItem | undefined> {
  const [row] = await db
    .select({ item: payoutItems })
    .from(payoutItems)
    .innerJoin(payouts, eq(payouts.id, payoutItems.payoutId))
    .where(
      and(
        eq(payoutItems.settlementId, settlementId),
        sql`payout_state(${payouts.orgId}, ${payouts.provider}, ${payouts.payoutRef}) <> 'failed'`,
      ),
    )
    .limit(1);
  return row?.item;
}

/**
 * Puts settlements into a payout. A settlement belongs to at most one payout that has not failed
 * (founder decision 2026-11-19): the same settlement sent again for the same payout is
 * `duplicate`; while another payout that has not failed holds it, `conflict`. Once that payout's
 * latest row is `failed`, the settlement can go into a new payout; the old item stays as history.
 */
export async function addPayoutItems(
  db: Db,
  orgId: string,
  payoutId: string,
  settlementIds: readonly string[],
): Promise<RecordResult<PayoutItem>[]> {
  const out: RecordResult<PayoutItem>[] = [];
  for (const settlementId of settlementIds) {
    const values = { orgId, payoutId, settlementId };
    const [same] = await db
      .select()
      .from(payoutItems)
      .where(and(eq(payoutItems.payoutId, payoutId), eq(payoutItems.settlementId, settlementId)));
    if (same !== undefined) {
      out.push({ status: "duplicate", row: same });
      continue;
    }
    const holder = await activePayoutOf(db, settlementId);
    if (holder !== undefined) {
      out.push({
        status: "conflict",
        row: holder,
        conflicts: differences(holder, values),
      });
      continue;
    }
    out.push(
      await insertOnce(
        db,
        payoutItems,
        values,
        allOf(eq(payoutItems.payoutId, payoutId), eq(payoutItems.settlementId, settlementId)),
      ),
    );
  }
  return out;
}

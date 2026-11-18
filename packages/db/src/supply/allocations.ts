import { eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { allocations } from "../schema.js";
import { type RecordResult, allOf, insertOnce } from "./record.js";

export type AllocationInput = typeof allocations.$inferInsert;
export type Allocation = typeof allocations.$inferSelect;

/**
 * Allocates (part of) a payment to a supply. Natural key: (payment, supply, kind), or the
 * reversed allocation for a reversal. The database refuses an allocation that would take the
 * payment over its amount, a wrong asset, a missing exchange rate, or another org's rows.
 */
export const allocate = (db: Db, a: AllocationInput): Promise<RecordResult<Allocation>> =>
  insertOnce(
    db,
    allocations,
    a,
    a.kind === "reversal" && typeof a.reversesAllocationId === "string"
      ? eq(allocations.reversesAllocationId, a.reversesAllocationId)
      : allOf(
          eq(allocations.transactionId, a.transactionId),
          eq(allocations.supplyId, a.supplyId),
          eq(allocations.kind, a.kind),
        ),
  );

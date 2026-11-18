import { eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { settlements } from "../schema.js";
import { type RecordResult, allOf, insertOnce } from "./record.js";

export type SettlementInput = typeof settlements.$inferInsert;
export type Settlement = typeof settlements.$inferSelect;

/** Records one settlement state once per (org, rail, settlement_ref, kind, source, finality). */
export const recordSettlement = (db: Db, s: SettlementInput): Promise<RecordResult<Settlement>> =>
  insertOnce(
    db,
    settlements,
    s,
    allOf(
      eq(settlements.orgId, s.orgId),
      eq(settlements.rail, s.rail),
      eq(settlements.settlementRef, s.settlementRef),
      eq(settlements.kind, s.kind),
      eq(settlements.source, s.source),
      eq(settlements.finality, s.finality),
    ),
  );

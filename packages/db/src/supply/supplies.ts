import { eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { supplies, supplyEvents } from "../schema.js";
import { type RecordResult, allOf, insertOnce } from "./record.js";

export type SupplyInput = typeof supplies.$inferInsert;
export type Supply = typeof supplies.$inferSelect;

/** Records a supply once per (org, external_ref). */
export const recordSupply = (db: Db, s: SupplyInput): Promise<RecordResult<Supply>> =>
  insertOnce(
    db,
    supplies,
    s,
    allOf(eq(supplies.orgId, s.orgId), eq(supplies.externalRef, s.externalRef)),
  );

export type SupplyEventInput = typeof supplyEvents.$inferInsert;
export type SupplyEvent = typeof supplyEvents.$inferSelect;

/** Records a supply event once per (supply, kind, occurred_at). */
export const recordSupplyEvent = (
  db: Db,
  e: SupplyEventInput,
): Promise<RecordResult<SupplyEvent>> =>
  insertOnce(
    db,
    supplyEvents,
    e,
    allOf(
      eq(supplyEvents.supplyId, e.supplyId),
      eq(supplyEvents.kind, e.kind),
      eq(supplyEvents.occurredAt, e.occurredAt),
    ),
  );

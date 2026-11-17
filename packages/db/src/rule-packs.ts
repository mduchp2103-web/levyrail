import { and, desc, eq, gt, isNull, lte, ne, or } from "drizzle-orm";
import type { Db } from "./db.js";
import { rulePacks } from "./schema.js";

export type RulePack = typeof rulePacks.$inferSelect;

/**
 * Bitemporal lookup: the rule pack in force at `at` (validity axis), as the system
 * knew it at `asOfRecorded` (recording axis, default now). Draft packs are ignored.
 * Ties on valid_from are broken by the latest recording (a later correction wins).
 */
export async function getActiveRulePack(
  db: Db,
  jurisdictionCode: string,
  at: Date,
  asOfRecorded: Date = new Date(),
): Promise<RulePack | undefined> {
  const rows = await db
    .select()
    .from(rulePacks)
    .where(
      and(
        eq(rulePacks.jurisdictionCode, jurisdictionCode),
        ne(rulePacks.status, "draft"),
        lte(rulePacks.recordedAt, asOfRecorded),
        lte(rulePacks.validFrom, at),
        or(isNull(rulePacks.validTo), gt(rulePacks.validTo, at)),
      ),
    )
    .orderBy(desc(rulePacks.validFrom), desc(rulePacks.recordedAt))
    .limit(1);
  return rows[0];
}

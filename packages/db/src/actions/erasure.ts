import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/**
 * The tombstone the erasure writes into a text column it may not delete (ADR-010 §2.1). A reader
 * hides it; it is never taken as the sign of an erasure (the marker row is).
 */
export const ERASED_TEXT = "erased";

/**
 * When the content of `orgId` was erased, or null (ADR-010 §2.1: the marker is the row in
 * `org_content_erasures`, never a value in a content column). Every path that reads snapshot
 * content to act asks this first and stops (ADR-010 §2.4 point 1). Run inside `withOrg`.
 */
export async function contentErasedAt(db: Db, orgId: string): Promise<Date | null> {
  const r: unknown = await db.execute(
    sql`select erased_at from org_content_erasures where org_id = ${orgId}::uuid`,
  );
  const at = (r as { rows: { erased_at: string | Date }[] }).rows[0]?.erased_at;
  return at === undefined ? null : new Date(at);
}

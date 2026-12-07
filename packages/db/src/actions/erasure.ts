import { sql } from "drizzle-orm";
import type { Db } from "../db.js";

/**
 * When the content of `orgId` was erased, or null (ADR-010 §2.1: the marker is the row in
 * `org_content_erasures`, never a value in a content column). Every path that reads snapshot
 * content to act asks this first and stops (ADR-010 §2.4 point 1). Run inside `withOrg`.
 */
export async function contentErasedAt(db: Db, orgId: string): Promise<Date | null> {
  const r = (await db.execute(
    sql`select erased_at from org_content_erasures where org_id = ${orgId}::uuid`,
  )) as unknown as { rows: { erased_at: string | Date }[] };
  const at = r.rows[0]?.erased_at;
  return at === undefined ? null : new Date(at);
}

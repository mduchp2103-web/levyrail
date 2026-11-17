import { sql } from "drizzle-orm";
import type { Db } from "./db.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` in a transaction scoped to `orgId` (`SET LOCAL app.org_id`).
 * Row-level security then limits every query to that org (and, for a platform, its sellers).
 */
export async function withOrg<T>(db: Db, orgId: string, fn: (tx: Db) => Promise<T>): Promise<T> {
  if (!UUID_RE.test(orgId)) throw new RangeError(`Invalid org id: ${orgId}`);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.org_id', ${orgId}, true)`);
    return fn(tx);
  });
}

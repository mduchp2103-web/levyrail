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

/**
 * `withOrg` in one read-only REPEATABLE READ transaction: every statement sees the same
 * snapshot, so a document assembled from several reads (a receipt) is coherent even while
 * decisions, events and jobs commit concurrently (Codex, #98).
 */
export async function withOrgSnapshot<T>(
  db: Db,
  orgId: string,
  fn: (tx: Db) => Promise<T>,
): Promise<T> {
  if (!UUID_RE.test(orgId)) throw new RangeError(`Invalid org id: ${orgId}`);
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`select set_config('app.org_id', ${orgId}, true)`);
      return fn(tx);
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

// LEV-012 A5a (docs/lev-012/spec.md §6.1): an action that leaves the approval stage without a
// token (rejected, cancelled, expired) gives its hold back in the same transaction; the database
// refuses to commit it otherwise (S4). Only a delegated action has a hold.
import { eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { releaseHold } from "../cost/holds.js";
import { modelOperations } from "../schema.js";

/**
 * Releases the hold of a delegated action, if it has one. False when there was none (an action
 * from before the hold, or a managed one) or it was already released; never throws for those.
 */
export async function releaseActionHold(
  tx: Db,
  actionId: string,
  reason: "rejected" | "cancelled" | "expired" | "invalidated",
): Promise<boolean> {
  const [op] = await tx
    .select({ id: modelOperations.id })
    .from(modelOperations)
    .where(eq(modelOperations.actionId, actionId));
  if (op === undefined) return false;
  return releaseHold(tx, op.id, reason);
}

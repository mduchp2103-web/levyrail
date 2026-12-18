// ADR-020 §3.6: the undo fields of the action object that are read live, never signed (§2.7):
// `undo`, the id of an action's live undo (§2.3), and `undone_by`, that id once the undo's
// verification is VERIFIED (rule 6). `undoes` is the row's own `undoes_action_id`.
import { and, eq, inArray, ne } from "drizzle-orm";
import type { Db } from "../db.js";
import { actions } from "../schema.js";

export interface UndoLink {
  /** The live undo of the action (§2.3). */
  readonly undo: string;
  /** The same id once that undo is VERIFIED, else null (§3.6). */
  readonly undoneBy: string | null;
}

/**
 * The live undo of each of `actionIds` in `orgId` (the credential's org): at most one per action
 * (`actions_one_live_undo`, 0146). An action without one is absent from the map. Run inside
 * `withOrg` (or `withOrgSnapshot`, as one read with the action rows).
 */
export async function readUndoLinks(
  tx: Db,
  orgId: string,
  actionIds: readonly string[],
): Promise<Map<string, UndoLink>> {
  const links = new Map<string, UndoLink>();
  if (actionIds.length === 0) return links;
  const rows = await tx
    .select({
      id: actions.id,
      undoes: actions.undoesActionId,
      verification: actions.verificationStatus,
    })
    .from(actions)
    .where(
      and(
        eq(actions.orgId, orgId),
        inArray(actions.undoesActionId, [...actionIds]),
        // §2.3, as the index of 0146: pending or authorized, and not FAILED.
        inArray(actions.authorizationStatus, ["PENDING", "AUTHORIZED"]),
        ne(actions.executionStatus, "FAILED"),
      ),
    );
  for (const r of rows) {
    if (r.undoes === null) continue;
    // Two live undos cannot exist (0146); were they ever read, the answer would be ambiguous.
    if (links.has(r.undoes)) throw new Error("undo links: two live undos of one action");
    links.set(r.undoes, {
      undo: r.id,
      undoneBy: r.verification === "VERIFIED" ? r.id : null,
    });
  }
  return links;
}

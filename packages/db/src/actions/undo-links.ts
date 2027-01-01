// ADR-020 §3.6: the undo fields of the action object that are read live, never signed (§2.7):
// `undo`, the id of an action's live undo (§2.3), and `undone_by`, that id once the undo's
// verification is VERIFIED (rule 6). `undoes` is the row's own `undoes_action_id`.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { actionEvents, actions } from "../schema.js";

export interface UndoLink {
  /** The live undo of the action (§2.3). */
  readonly undo: string;
  /** The same id once that undo is VERIFIED, else null (§3.6). */
  readonly undoneBy: string | null;
}

/**
 * The live undo of each of `actionIds` in `orgId` (the credential's org): at most one per action
 * (`actions_one_live_undo`, 0146). An action without one is absent from the map. Run inside
 * `withOrgSnapshot`, as one read with the action rows.
 *
 * No agent or sandbox condition: the 0146 trigger gives an undo the agent, API key and sandbox
 * flag of the action it undoes, so a key that may read the original may read its undo. The caller
 * has already read the originals with its own agent and sandbox scope.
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
        // §2.3, as the partial index of 0146: pending or authorized, and not FAILED. Literals, not
        // parameters, so the index predicate matches under a generic plan as well.
        sql`${actions.authorizationStatus} in ('PENDING', 'AUTHORIZED')`,
        sql`${actions.executionStatus} <> 'FAILED'`,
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

/**
 * ADR-020 §13 A6: when the undo of `actionId` was verified, for the public receipt: the
 * `occurred_at` of the undo's latest verification event, while that undo is VERIFIED (rule 6); null
 * otherwise, and always for an undo itself (it is never undone). Nothing else of the undo is
 * returned. Run inside the snapshot that reads the receipt.
 */
export async function readUndoneAt(tx: Db, orgId: string, actionId: string): Promise<Date | null> {
  const undo = (await readUndoLinks(tx, orgId, [actionId])).get(actionId)?.undoneBy ?? null;
  if (undo === null) return null;
  const [e] = await tx
    .select({ to: actionEvents.toStatus, at: actionEvents.occurredAt })
    .from(actionEvents)
    .where(
      and(
        eq(actionEvents.orgId, orgId),
        eq(actionEvents.actionId, undo),
        sql`${actionEvents.axis} = 'verification'`,
      ),
    )
    .orderBy(desc(actionEvents.seq))
    .limit(1);
  // The status and its event commit together (rule 3), so another last event is a broken history.
  if (e?.to !== "VERIFIED") throw new Error("undone at: a VERIFIED undo without its event");
  return e.at;
}

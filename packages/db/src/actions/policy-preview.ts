import type { PolicyDecision, PreviewAction } from "@levyrail/actions-core";
import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { actionSnapshots, actions, cmsSites } from "../schema.js";

/** The periods a preview may ask for (docs/debut/f5-sandbox-replay-spec.md §2). */
export type PreviewPeriodDays = 7 | 30;

/**
 * The org's actions of the last `days` days, newest first, at most `limit`, each with what the
 * policy is decided from (f5 spec §2, §7): a generic action's stored snapshot, a managed CMS
 * action's site base URL as it is now. Run under `withOrgSnapshot(orgId)`: one read-only
 * REPEATABLE READ transaction, so the period's edge (`now()`, the transaction's start) and the
 * rows are one snapshot, and RLS keeps the read to the org. The explicit `org_id` filter is the
 * second lock, not the only one. Reads only; writes nothing.
 *
 * A row whose snapshot or site is missing is still returned, with a subject that cannot be
 * evaluated: the preview reports it as `unreadable`, never skips it.
 */
export async function readActionsForPreview(
  tx: Db,
  input: { readonly orgId: string; readonly days: PreviewPeriodDays; readonly limit: number },
): Promise<PreviewAction[]> {
  // Runtime check: the value may come from a request, whatever its static type says.
  const days: number = input.days;
  if (days !== 7 && days !== 30) throw new RangeError("days must be 7 or 30");
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 1000)
    throw new RangeError("limit must be an integer from 1 to 1000");
  const rows = await tx
    .select({
      id: actions.id,
      type: actions.type,
      createdAt: actions.createdAt,
      sandbox: actions.sandbox,
      decision: actions.policyDecision,
      targetKind: actions.targetKind,
      content: actionSnapshots.content,
      baseUrl: cmsSites.baseUrl,
    })
    .from(actions)
    .leftJoin(
      actionSnapshots,
      and(eq(actionSnapshots.actionId, actions.id), eq(actionSnapshots.orgId, actions.orgId)),
    )
    .leftJoin(cmsSites, and(eq(cmsSites.id, actions.siteId), eq(cmsSites.orgId, actions.orgId)))
    .where(
      and(
        eq(actions.orgId, input.orgId),
        sql`${actions.createdAt} >= now() - make_interval(days => ${input.days})`,
      ),
    )
    .orderBy(desc(actions.createdAt), desc(actions.id))
    .limit(input.limit);
  return rows.map((r) => ({
    action_id: r.id,
    type: r.type,
    created_at: r.createdAt,
    sandbox: r.sandbox,
    decision_then: r.decision as PolicyDecision,
    subject:
      r.targetKind === "cms_post"
        ? r.baseUrl === null
          ? // No site row: nothing to decide from. A snapshot that is not one is unreadable.
            { kind: "generic", snapshot: null }
          : {
              kind: "managed_cms",
              site_base_url: r.baseUrl,
              action_type: r.type === "cms.unpublish_post" ? r.type : "cms.publish_post",
            }
        : { kind: "generic", snapshot: r.content ?? null },
  }));
}

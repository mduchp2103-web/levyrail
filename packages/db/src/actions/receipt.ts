import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../db.js";
import {
  actionEvents,
  actionSnapshots,
  actions,
  approvals,
  publishAttempts,
  workflows,
} from "../schema.js";
import { ERASED_TEXT, contentErasedAt } from "./erasure.js";
import { ActionError } from "./errors.js";

export interface ActionReceipt {
  readonly actionId: string;
  readonly workflowId: string;
  readonly type: string;
  readonly target: {
    readonly siteId: string;
    readonly postId: string;
    readonly draftVersion: string;
  };
  readonly status: {
    readonly authorization: string;
    readonly execution: string;
    readonly verification: string;
    readonly closedAt: string | null;
  };
  /** `content` is null and `erasedAt` is set once the org's content was erased (ADR-010 §2.5). */
  readonly snapshot: {
    readonly schema: string;
    readonly hash: string;
    readonly content: unknown;
    readonly erasedAt: string | null;
  };
  readonly approval: {
    readonly decision: string;
    readonly approverUserId: string;
    readonly snapshotHash: string;
    readonly decidedAt: string;
  } | null;
  readonly attempts: readonly { readonly attemptNo: number; readonly startedAt: string }[];
  readonly events: readonly {
    readonly seq: number;
    readonly axis: string;
    readonly from: string;
    readonly to: string;
    readonly actor: { readonly kind: string; readonly id: string | null };
    readonly source: string;
    readonly reason: string | null;
    readonly occurredAt: string;
  }[];
}

/**
 * The receipt of one action: current status on each axis, the approved snapshot, the decision
 * and who made it, the attempts and the full event history (blueprint §3 step 7). Cost lines
 * join in LEV-004. Only rows of the caller's org are visible (`withOrg`).
 */
export async function readReceipt(db: Db, orgId: string, actionId: string): Promise<ActionReceipt> {
  const [a] = await db
    .select({ a: actions, w: workflows.id })
    .from(actions)
    .innerJoin(workflows, eq(workflows.id, actions.workflowId))
    .where(
      and(eq(actions.orgId, orgId), eq(actions.id, actionId), eq(actions.targetKind, "cms_post")),
    );
  if (a === undefined) throw new ActionError("not_found", "action not found");
  // This receipt is the CMS one. `actions_target_shape` guarantees the three columns for
  // cms_post; a generic action gets its receipt with the delegated routes (ADR-007 §2.2).
  const { siteId, postId, draftVersion } = a.a;
  if (siteId === null || postId === null || draftVersion === null)
    throw new ActionError("not_found", "action not found");
  const erasedAt = await contentErasedAt(db, a.a.orgId);
  const [snap] = await db
    .select()
    .from(actionSnapshots)
    .where(eq(actionSnapshots.actionId, actionId));
  const [ap] = await db.select().from(approvals).where(eq(approvals.actionId, actionId));
  const attempts = await db
    .select()
    .from(publishAttempts)
    .where(eq(publishAttempts.actionId, actionId))
    .orderBy(asc(publishAttempts.attemptNo));
  const events = await db
    .select()
    .from(actionEvents)
    .where(eq(actionEvents.actionId, actionId))
    .orderBy(asc(actionEvents.seq));
  return {
    actionId: a.a.id,
    workflowId: a.w,
    type: a.a.type,
    target: { siteId, postId, draftVersion },
    status: {
      authorization: a.a.authorizationStatus,
      execution: a.a.executionStatus,
      verification: a.a.verificationStatus,
      closedAt: a.a.closedAt?.toISOString() ?? null,
    },
    snapshot: {
      schema: a.a.snapshotSchema,
      hash: a.a.snapshotHash,
      content: erasedAt !== null ? null : (snap?.content ?? null),
      erasedAt: erasedAt?.toISOString() ?? null,
    },
    approval:
      ap === undefined
        ? null
        : {
            decision: ap.decision,
            approverUserId: ap.approverUserId,
            snapshotHash: ap.snapshotHash,
            decidedAt: ap.decidedAt.toISOString(),
          },
    attempts: attempts.map((x) => ({
      attemptNo: x.attemptNo,
      startedAt: x.startedAt.toISOString(),
    })),
    events: events.map((e) => ({
      seq: e.seq,
      axis: e.axis,
      from: e.fromStatus,
      to: e.toStatus,
      actor: { kind: e.actorKind, id: e.actorId },
      source: e.source,
      reason:
        erasedAt !== null && (e.recordedAt <= erasedAt || e.reason === ERASED_TEXT)
          ? null
          : e.reason,
      occurredAt: e.occurredAt.toISOString(),
    })),
  };
}

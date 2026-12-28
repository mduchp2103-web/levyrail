import { and, eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { actions, approvals, jobs } from "../schema.js";
import { ActionError } from "./errors.js";
import { releaseActionHold } from "./hold-release.js";
import type { UserPrincipal } from "./principals.js";
import { lockAction, stopBeforeDispatch, transition } from "./transitions.js";
import { X402_PAYMENT_ACTION_TYPE, recheckWallet } from "./wallets.js";

const SYSTEM = { kind: "system" } as const;

export interface Decision {
  readonly decision: "approve" | "reject";
  /** The snapshot hash the approver was shown; must equal the action's. */
  readonly snapshotHash: string;
  /**
   * Set when the decision was a button press in chat (f2 §4, ADR-013 §2.1): the event keeps
   * `source: "approval"` and carries `data.channel`. Absent: the dashboard.
   */
  readonly channel?: "telegram" | "slack";
}

/**
 * Records an approver's decision (blueprint §3 step 4). In one transaction: the approval row
 * (one per action, on the shown snapshot), the authorization event and, on approve, the
 * execution event QUEUED and a `dispatch` job. An expired action is expired instead.
 * Run inside `withOrg` with a human principal (scope `approvals:decide`).
 */
export async function decideApproval(
  db: Db,
  principal: UserPrincipal,
  actionId: string,
  d: Decision,
  now: Date,
): Promise<"approved" | "rejected"> {
  // R6-14a: the action lock first, as the cancel, the resolution and the job outcomes take it. A
  // decision that meets a cancel then reads the state the cancel committed (→ not_pending), and a
  // cancel that meets a decision waits for it and cancels after it. Held to the end of the caller's
  // transaction (`withOrg`). Not every writer takes this lock: `expire_action` (0053) takes only
  // the row, so an expiry that commits between this read and the event still ends in a 40001.
  await lockAction(db, actionId);
  const [a] = await db
    .select()
    .from(actions)
    .where(and(eq(actions.orgId, principal.orgId), eq(actions.id, actionId)));
  if (a === undefined) throw new ActionError("not_found", "action not found");
  if (a.authorizationStatus !== "PENDING")
    throw new ActionError("not_pending", `the action is ${a.authorizationStatus}`);
  if (a.expiresAt.getTime() <= now.getTime()) {
    await stopBeforeDispatch(
      db,
      a.orgId,
      a.id,
      "EXPIRED",
      { kind: "system" },
      "decide",
      now,
      "approval offer expired",
    );
    throw new ActionError("expired", "the approval offer has expired");
  }
  if (d.snapshotHash !== a.snapshotHash)
    throw new ActionError(
      "snapshot_mismatch",
      "the decision was made on another version of the content",
    );
  const actor = { kind: "user", id: principal.userId } as const;
  const data = d.channel === undefined ? {} : { channel: d.channel };
  await db.transaction(async (tx) => {
    await tx.insert(approvals).values({
      orgId: a.orgId,
      actionId: a.id,
      decision: d.decision,
      approverUserId: principal.userId,
      snapshotHash: d.snapshotHash,
      decidedAt: now,
    });
    if (d.decision === "reject") {
      await transition(
        tx,
        a.orgId,
        a.id,
        "authorization",
        "PENDING",
        "REJECTED",
        actor,
        "approval",
        now,
        null,
        data,
      );
      if (a.executionMode === "delegated") await releaseActionHold(tx, a.id, "rejected");
      return;
    }
    await transition(
      tx,
      a.orgId,
      a.id,
      "authorization",
      "PENDING",
      "AUTHORIZED",
      actor,
      "approval",
      now,
      null,
      data,
    );
    // The agent executes a delegated action itself: approval queues nothing (ADR-007 §2.2).
    if (a.executionMode === "delegated") {
      // ADR-009 §2.4a: the approval is recorded, and a payment its wallet's limits no longer
      // allow is invalidated in the same transaction (both holds go back).
      const refusal = a.type === X402_PAYMENT_ACTION_TYPE ? await recheckWallet(tx, a.id) : null;
      if (refusal !== null)
        await stopBeforeDispatch(tx, a.orgId, a.id, "INVALIDATED", SYSTEM, "wallet", now, refusal);
      return;
    }
    await transition(
      tx,
      a.orgId,
      a.id,
      "execution",
      "NOT_STARTED",
      "QUEUED",
      actor,
      "approval",
      now,
    );
    await tx
      .insert(jobs)
      .values({ orgId: a.orgId, kind: "dispatch", actionId: a.id, runAfter: now });
  });
  return d.decision === "approve" ? "approved" : "rejected";
}

/** Cancels an action before the worker claims its dispatch (blueprint §4.2). */
export async function cancelAction(
  db: Db,
  principal: { readonly orgId: string; readonly agentId?: string; readonly userId?: string },
  actionId: string,
  now: Date,
  reason: string | null = null,
): Promise<"cancelled"> {
  const [a] = await db
    .select({ id: actions.id })
    .from(actions)
    .where(and(eq(actions.orgId, principal.orgId), eq(actions.id, actionId)));
  if (a === undefined) throw new ActionError("not_found", "action not found");
  const actor =
    principal.userId !== undefined
      ? ({ kind: "user", id: principal.userId } as const)
      : principal.agentId !== undefined
        ? ({ kind: "agent", id: principal.agentId } as const)
        : ({ kind: "system" } as const);
  const ok = await stopBeforeDispatch(
    db,
    principal.orgId,
    actionId,
    "CANCELLED",
    actor,
    "cancel",
    now,
    reason,
  );
  if (!ok) throw new ActionError("too_late", "the action is already dispatching or finished");
  return "cancelled";
}

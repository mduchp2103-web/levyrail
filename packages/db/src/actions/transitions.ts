import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { actionEvents, actions, jobs } from "../schema.js";

export type Actor =
  | { readonly kind: "agent"; readonly id: string }
  | { readonly kind: "user"; readonly id: string }
  | { readonly kind: "system" };

/** Appends one transition; the database trigger checks and applies it (ADR-001 §3). */
export async function transition(
  db: Db,
  orgId: string,
  actionId: string,
  axis: "authorization" | "execution" | "verification",
  from: string,
  to: string,
  actor: Actor,
  source: string,
  at: Date,
  reason: string | null = null,
): Promise<void> {
  await db.insert(actionEvents).values({
    orgId,
    actionId,
    axis,
    fromStatus: from,
    toStatus: to,
    actorKind: actor.kind,
    actorId: actor.kind === "system" ? null : actor.id,
    source,
    reason,
    occurredAt: at,
  });
}

/**
 * Serialises everything that may move one action (cancel, expire, dispatch) for the rest of the
 * transaction. An advisory lock needs no UPDATE right; the event trigger still checks
 * from_status, so even without it a stale writer could not win.
 */
export async function lockAction(db: Db, actionId: string): Promise<void> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${actionId}, 0))`);
}

/** Cancels the open (queued or claimed) jobs of an action. */
export async function cancelOpenJobs(db: Db, actionId: string): Promise<void> {
  const open = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(eq(jobs.actionId, actionId), inArray(jobs.status, ["queued", "claimed"])));
  for (const j of open) await db.execute(sql`select finish_job(${j.id}::uuid, 'cancelled')`);
}

/**
 * Stops an action before dispatch: execution QUEUED → NOT_STARTED (if queued), then
 * authorization → `to`, and its open jobs are cancelled. Returns false when the worker already
 * claimed the dispatch (execution past QUEUED), which is "too late". One transaction.
 */
export async function stopBeforeDispatch(
  db: Db,
  orgId: string,
  actionId: string,
  to: "CANCELLED" | "EXPIRED" | "INVALIDATED",
  actor: Actor,
  source: string,
  at: Date,
  reason: string | null,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockAction(tx, actionId);
    const [a] = await tx
      .select()
      .from(actions)
      .where(and(eq(actions.orgId, orgId), eq(actions.id, actionId)));
    if (a === undefined) return false;
    if (!["NOT_STARTED", "QUEUED"].includes(a.executionStatus)) return false;
    if (!["PENDING", "AUTHORIZED"].includes(a.authorizationStatus)) return false;
    if (a.executionStatus === "QUEUED")
      await transition(
        tx,
        orgId,
        actionId,
        "execution",
        "QUEUED",
        "NOT_STARTED",
        actor,
        source,
        at,
        reason,
      );
    await transition(
      tx,
      orgId,
      actionId,
      "authorization",
      a.authorizationStatus,
      to,
      actor,
      source,
      at,
      reason,
    );
    await cancelOpenJobs(tx, actionId);
    return true;
  });
}

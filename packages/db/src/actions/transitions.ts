import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { RECEIPT_JOB_KINDS, actionEvents, actions, jobs } from "../schema.js";
import { releaseActionHold } from "./hold-release.js";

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
  data: Record<string, unknown> = {},
): Promise<void> {
  await db.insert(actionEvents).values({
    data,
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

/**
 * Cancels the open jobs of an action. A queued job is cancelled directly; a claimed job only
 * with its current claim token. Returns false when a claimed job exists and no matching token was
 * given: a worker holds the dispatch, so it is too late to stop the action from outside.
 * The guarded update in `finish_job` decides, not the earlier read: a claim that wins between
 * the read and the update makes `finish_job` change no row, and this returns false (Codex, #91).
 * The caller must then roll back what it already did in the transaction.
 */
export async function cancelOpenJobs(db: Db, actionId: string, claim?: ClaimRef): Promise<boolean> {
  const open = await db
    .select({ id: jobs.id, status: jobs.status })
    .from(jobs)
    .where(
      and(
        eq(jobs.actionId, actionId),
        inArray(jobs.status, ["queued", "claimed"]),
        // A signing job (ADR-018a §2.5) is not the action's work: it is never cancelled here.
        notInArray(jobs.kind, [...RECEIPT_JOB_KINDS]),
      ),
    );
  if (open.some((j) => j.status === "claimed" && j.id !== claim?.jobId)) return false;
  for (const j of open) {
    const r: unknown = await db.execute(
      sql`select finish_job(${j.id}::uuid, 'cancelled', ${j.id === claim?.jobId ? claim.claimToken : null}::uuid) as ok`,
    );
    if ((r as { rows: { ok: boolean }[] }).rows[0]?.ok !== true) return false;
  }
  return true;
}

/** Thrown inside `stopBeforeDispatch`'s transaction to roll back a cancellation that lost. */
class LostToClaim extends Error {}

/** The worker's proof of its claim (ADR-001a §2). */
export interface ClaimRef {
  readonly jobId: string;
  readonly claimToken: string;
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
  claim?: ClaimRef,
): Promise<boolean> {
  try {
    return await stopBeforeDispatchTx(db, orgId, actionId, to, actor, source, at, reason, claim);
  } catch (e) {
    if (e instanceof LostToClaim) return false;
    throw e;
  }
}

async function stopBeforeDispatchTx(
  db: Db,
  orgId: string,
  actionId: string,
  to: "CANCELLED" | "EXPIRED" | "INVALIDATED",
  actor: Actor,
  source: string,
  at: Date,
  reason: string | null,
  claim?: ClaimRef,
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
    // Only before the worker's claim (blueprint §4.2), unless the claimant itself stops it.
    // A job cancelled earlier in this loop is rolled back with the savepoint.
    if (!(await cancelOpenJobs(tx, actionId, claim))) throw new LostToClaim();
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
    // A delegated action holds budget from its proposal; it goes back with the action (S4).
    if (a.executionMode === "delegated")
      await releaseActionHold(
        tx,
        actionId,
        to.toLowerCase() as "cancelled" | "expired" | "invalidated",
      );
    return true;
  });
}

import { and, count, eq } from "drizzle-orm";
import type { Db } from "../db.js";
import { actionEvents, actionObservations, actions, executionReports, jobs } from "../schema.js";
import { lockAction, transition } from "../actions/transitions.js";
import {
  type HeldJob,
  RECONCILE_BACKOFF_MINUTES,
  type ReconcileResult,
  finish,
  underClaim,
} from "./outcome.js";

/** What one read-only observation of a delegated action found (docs/lev-013/spec.md §5c). */
export interface Observation {
  /** The planned check that was run, e.g. `http_check`. */
  readonly check: string;
  readonly result: "present" | "not_seen" | "inconclusive";
  /** Absent when no hop passed the address checks; never absent for `present`. */
  readonly addressClass?: "public" | "dev_allowed";
  /** The evidence of the check: no secret, no body. */
  readonly evidence: Record<string, unknown>;
  readonly checkedAt: Date;
}

/**
 * The end of the reconcile job of a delegated action (ADR-007 §2.4 item 1), one transaction
 * under the live claim: the observation is stored, and only `present` moves the execution
 * `UNKNOWN → SUCCEEDED` (source `reconcile`, citing the stored row) and queues the verify job.
 * `not_seen` and `inconclusive` change nothing and schedule the next read on the schedule of
 * ADR-001c §1; after the last one nothing is scheduled (manual check). `null` = this action
 * cannot be observed: the job ends, nothing is stored, nothing is scheduled. Never FAILED.
 * F12-2 (0188): once the token lapsed (the token_expiry job ended the execution UNKNOWN) or the
 * report came late, the observation is stored and the job ends as a manual check.
 */
export async function recordObservation(
  db: Db,
  job: HeldJob,
  seen: Observation | null,
  now: Date,
): Promise<ReconcileResult | "claim_lost"> {
  return underClaim(db, job, "reconcile", now, async (tx) => {
    await lockAction(tx, job.actionId);
    const [a] = await tx
      .select({ exec: actions.executionStatus, mode: actions.executionMode })
      .from(actions)
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId)));
    if (a?.exec !== "UNKNOWN" || a.mode !== "delegated") {
      await finish(tx, job);
      return "not_unknown" as const;
    }
    if (seen === null) {
      await finish(tx, job);
      return "manual_check" as const;
    }
    const [row] = await tx
      .insert(actionObservations)
      .values({
        orgId: job.orgId,
        actionId: job.actionId,
        jobId: job.jobId,
        check: seen.check,
        result: seen.result,
        addressClass: seen.addressClass ?? null,
        evidence: seen.evidence,
        checkedAt: seen.checkedAt,
      })
      .returning({ id: actionObservations.id });
    if (row === undefined) throw new Error("observation not stored");
    const [lapse] = await tx
      .select({ id: actionEvents.id })
      .from(actionEvents)
      .where(
        and(
          eq(actionEvents.orgId, job.orgId),
          eq(actionEvents.actionId, job.actionId),
          eq(actionEvents.axis, "execution"),
          eq(actionEvents.toStatus, "UNKNOWN"),
          eq(actionEvents.source, "token_expiry"),
        ),
      )
      .limit(1);
    const [late] = await tx
      .select({ id: executionReports.id })
      .from(executionReports)
      .where(
        and(
          eq(executionReports.orgId, job.orgId),
          eq(executionReports.actionId, job.actionId),
          eq(executionReports.late, true),
        ),
      )
      .limit(1);
    if (lapse !== undefined || late !== undefined) {
      await finish(tx, job);
      return "manual_check" as const;
    }
    if (seen.result === "present") {
      await transition(
        tx,
        job.orgId,
        job.actionId,
        "execution",
        "UNKNOWN",
        "SUCCEEDED",
        { kind: "system" },
        "reconcile",
        now,
        "observed_present",
        { observation_id: row.id },
      );
      await finish(tx, job);
      await tx
        .insert(jobs)
        .values({ orgId: job.orgId, kind: "verify", actionId: job.actionId, runAfter: now });
      return "succeeded" as const;
    }
    await finish(tx, job);
    const [{ n } = { n: 0 }] = await tx
      .select({ n: count() })
      .from(jobs)
      .where(and(eq(jobs.actionId, job.actionId), eq(jobs.kind, "reconcile")));
    // n counts the reconcile jobs of this action so far, this one included.
    const wait = RECONCILE_BACKOFF_MINUTES[n - 1];
    if (wait === undefined) return "manual_check" as const;
    await tx.insert(jobs).values({
      orgId: job.orgId,
      kind: "reconcile",
      actionId: job.actionId,
      runAfter: new Date(now.getTime() + wait * 60_000),
    });
    return "retry_scheduled" as const;
  });
}

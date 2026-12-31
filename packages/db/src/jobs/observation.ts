import { and, count, eq, ne, or, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import {
  actionObservations,
  actionSnapshots,
  actions,
  connectorEvidenceKeys,
  executionReports,
  executionTokens,
  jobs,
  verificationResults,
} from "../schema.js";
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

/** Actions whose object never changes the time it was made (R7-C16-2). */
const IMMUTABLE_TYPES = [
  "stripe.refund",
  "shopify.refund_order",
  "woocommerce.refund_order",
] as const;

/**
 * F1 spec §4a.3, "used once", for the read that settles an UNKNOWN: a provider object that another
 * action of the org has verified, observed or reported as its own is not evidence for this one. A
 * report names the provider's bare id, and some evidence puts the place before it (`<channel>/<id>`,
 * `<store>/refund/<n>`): there the last part counts, for an action of the same type that names the
 * same place, since such a number is only unique in its store or channel. `<page>@<time>` is one edit
 * of many, so the page alone says nothing. A report `failed` claims nothing. The
 * read is then `not_seen` with the words of the verifier (`mismatch`, `object_reused`), and a person
 * decides when nothing else turns up. The lock is the verifier's (0159), so two reads of one object
 * take turns. Any other check, and any other result, is returned as it is.
 */
async function ofThisActionOnly(
  tx: Db,
  job: HeldJob,
  type: string,
  undo: boolean,
  seen: Observation,
): Promise<Observation> {
  const { provider, object_id: object } = seen.evidence;
  if (seen.check !== "connector_read" || seen.result !== "present") return seen;
  if (typeof provider !== "string" || typeof object !== "string")
    return { ...seen, result: "inconclusive" };
  const key = `${object}${undo ? "#undo" : ""}`;
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`connector:${job.orgId}:${provider}:${key}`}, 0))`,
  );
  const verified = await tx
    .select({ id: connectorEvidenceKeys.actionId })
    .from(connectorEvidenceKeys)
    .where(
      and(
        eq(connectorEvidenceKeys.orgId, job.orgId),
        eq(connectorEvidenceKeys.provider, provider),
        eq(connectorEvidenceKeys.objectId, key),
        ne(connectorEvidenceKeys.actionId, job.actionId),
      ),
    )
    .limit(1);
  // An undo reads the object of its original, so the two never stand in each other's way.
  const sameKind = undo
    ? sql`${actions.undoesActionId} is not null`
    : sql`${actions.undoesActionId} is null`;
  const observed = await tx
    .select({ id: actionObservations.actionId })
    .from(actionObservations)
    .innerJoin(actions, eq(actions.id, actionObservations.actionId))
    .where(
      and(
        eq(actionObservations.orgId, job.orgId),
        ne(actionObservations.actionId, job.actionId),
        eq(actionObservations.result, "present"),
        sql`${actionObservations.evidence}->>'provider' = ${provider}`,
        sql`${actionObservations.evidence}->>'object_id' = ${object}`,
        sameKind,
      ),
    )
    .limit(1);
  // A Teams channel id holds ":" and "@" itself, so "/" is looked at first.
  const parts = object.split(object.includes("/") ? "/" : ":");
  const [place, last] = [parts[0] ?? "", parts.at(-1) ?? ""];
  const byLastPart =
    parts.length < 2 || last.includes("@") || (!object.includes("/") && object.includes("@"))
      ? sql`false`
      : sql`${executionReports.externalActionId} = ${last} and ${actions.type} = ${type}
          and exists (select 1 from ${actionSnapshots} s, jsonb_each_text(
                        case jsonb_typeof(s.content->'payload') when 'object' then s.content->'payload' end) p
                      where s.action_id = ${actions.id} and s.org_id = ${job.orgId}
                        and p.value = ${place})`;
  // R7-C16-2: a report claims nothing once the stored check of its own action failed on this very
  // object AND the provider made that object clearly before the action's only token was issued: it
  // is not a refund made with that token. Refunds only, whose creation time never changes. The margin covers
  // a provider clock behind ours. Any other failure, "of another payment" included, does not say who
  // made the refund, nor does a late report: those still hold the object, and a person looks.
  const made = sql`${verificationResults.evidence}->>'created_at'`;
  const disproved = sql`not (${actions.type} in ${sql.raw(`('${IMMUTABLE_TYPES.join("','")}')`)}
    and exists (select 1 from ${verificationResults} join ${executionTokens}
                  on ${executionTokens.actionId} = ${verificationResults.actionId}
                 and ${executionTokens.orgId} = ${verificationResults.orgId}
                where ${verificationResults.orgId} = ${job.orgId}
                  and ${verificationResults.actionId} = ${executionReports.actionId}
                  and ${verificationResults.check} = 'connector_read'
                  and ${verificationResults.result} = 'fail'
                  and ${verificationResults.evidence}->>'provider' = ${provider}
                  and ${verificationResults.evidence}->>'object_id' = ${object}
                  and case when ${made} ~ '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d+)?(Z|[+-]\\d\\d:\\d\\d)$'
                           then (${made})::timestamptz < ${executionTokens.issuedAt} - interval '60 seconds'
                           else false end))`;
  const reported = await tx
    .select({ id: executionReports.actionId })
    .from(executionReports)
    .innerJoin(actions, eq(actions.id, executionReports.actionId))
    .where(
      and(
        eq(executionReports.orgId, job.orgId),
        ne(executionReports.actionId, job.actionId),
        or(eq(executionReports.externalActionId, object), byLastPart),
        ne(executionReports.outcome, "failed"),
        disproved,
        sql`starts_with(${actions.type}, ${`${provider}.`})`,
        sameKind,
      ),
    )
    .limit(1);
  if (verified.length + observed.length + reported.length === 0) return seen;
  return {
    ...seen,
    result: "not_seen",
    evidence: { ...seen.evidence, verdict: "mismatch", failed: "object_reused" },
  };
}

/**
 * The end of the reconcile job of a delegated action (ADR-007 §2.4 item 1), one transaction
 * under the live claim: the observation is stored, and only `present` moves the execution
 * `UNKNOWN → SUCCEEDED` (source `reconcile`, citing the stored row) and queues the verify job.
 * `not_seen` and `inconclusive` change nothing and schedule the next read on the schedule of
 * ADR-001c §1; after the last one nothing is scheduled (manual check). `null` = this action
 * cannot be observed: the job ends, nothing is stored, nothing is scheduled. Never FAILED.
 * F12-2 (0188): for an `http.request` with no live `unknown` report (an unused, revoked or late
 * token), the observation is stored and the job ends as a manual check.
 */
export async function recordObservation(
  db: Db,
  job: HeldJob,
  read: Observation | null,
  now: Date,
): Promise<ReconcileResult | "claim_lost"> {
  return underClaim(db, job, "reconcile", now, async (tx) => {
    await lockAction(tx, job.actionId);
    const [a] = await tx
      .select({
        exec: actions.executionStatus,
        mode: actions.executionMode,
        type: actions.type,
        undoes: actions.undoesActionId,
      })
      .from(actions)
      .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId)));
    if (a?.exec !== "UNKNOWN" || a.mode !== "delegated") {
      await finish(tx, job);
      return "not_unknown" as const;
    }
    if (read === null) {
      await finish(tx, job);
      return "manual_check" as const;
    }
    const seen = await ofThisActionOnly(tx, job, a.type, a.undoes !== null, read);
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
    if (seen.result === "present") {
      // F12-2 (0188, ADR-006 §7.2 item 3): a `present` read makes an `http.request` SUCCEEDED only
      // after a live `unknown` report. Otherwise the read is stored, nothing more is queued, and a
      // person decides. A `not_seen` or `inconclusive` read keeps the backoff below either way.
      const mayLeave =
        a.type !== "http.request" ||
        (
          await tx
            .select({ id: executionReports.id })
            .from(executionReports)
            .where(
              and(
                eq(executionReports.orgId, job.orgId),
                eq(executionReports.actionId, job.actionId),
                eq(executionReports.late, false),
                eq(executionReports.outcome, "unknown"),
              ),
            )
            .limit(1)
        ).length > 0;
      if (!mayLeave) {
        await finish(tx, job);
        return "manual_check" as const;
      }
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

// Receipt JSON (docs/lev-002/api-spec.md §4.1–§4.2). Money: bigint micro-units in, strings out.
import type { ActionReceipt, CostLine, CostTotal, MoneyAmount } from "@levyrail/contracts";
import {
  type Db,
  actionEvents,
  actionSnapshots,
  actions,
  approvals,
  jobs,
  publishAttempts,
  users,
  verificationResults,
} from "@levyrail/db";
import { and, asc, eq, inArray } from "drizzle-orm";

/** A cost line before serialisation: amounts are bigint micro-units, never `number`. */
export type CostLineInput = {
  readonly kind: "publish" | "generation";
  readonly operationId: string | null;
  readonly costStatus: CostLine["cost_status"];
  readonly amount:
    | {
        readonly state: "known";
        readonly micros: bigint;
        readonly basis: "provider_usage" | "provider_billing";
        readonly level?: string;
      }
    | { readonly state: "pending"; readonly reservedMicros?: bigint }
    | { readonly state: "not_applicable"; readonly note: string };
};

/** Lines and total of the cost axis (§4.2.3): one pending line makes the total pending. */
export function costSection(
  currency: string,
  input: readonly CostLineInput[],
): ActionReceipt["cost"] {
  const lines: CostLine[] = input.map((l) => {
    const a = l.amount;
    const amount: MoneyAmount =
      a.state === "known"
        ? {
            state: "known",
            amount_micros: a.micros.toString(),
            basis: a.basis,
            ...(a.level !== undefined ? { level: a.level } : {}),
          }
        : a.state === "pending"
          ? a.reservedMicros !== undefined
            ? { state: "pending", reserved_micros: a.reservedMicros.toString() }
            : { state: "pending" }
          : { state: "not_applicable", note: a.note };
    return { kind: l.kind, operation_id: l.operationId, cost_status: l.costStatus, amount };
  });
  let known = 0n;
  let pending = false;
  for (const l of input) {
    if (l.amount.state === "known") known += l.amount.micros;
    if (l.amount.state === "pending") pending = true;
  }
  const total: CostTotal = pending
    ? { state: "pending", known_micros: known.toString() }
    : { state: "known", amount_micros: known.toString() };
  return { currency, lines, total };
}

const iso = (d: Date) => d.toISOString();
const outcomes = new Set(["succeeded", "failed", "unknown"]);

/**
 * The receipt of an action the caller may see; the caller has checked ownership (§1.4) in the
 * same transaction. Cost lines: the publish line (no per-post fee) until LEV-004 adds model
 * operations.
 */
export async function buildReceipt(
  tx: Db,
  orgId: string,
  actionId: string,
  currency: string,
): Promise<ActionReceipt> {
  const [a] = await tx
    .select()
    .from(actions)
    .where(and(eq(actions.orgId, orgId), eq(actions.id, actionId)));
  if (a === undefined) throw new Error("action not found");
  const [snap] = await tx.select().from(actionSnapshots).where(eq(actionSnapshots.actionId, a.id));
  const [ap] = await tx
    .select({ p: approvals, name: users.displayName })
    .from(approvals)
    .innerJoin(users, eq(users.id, approvals.approverUserId))
    .where(eq(approvals.actionId, a.id));
  const attempts = await tx
    .select()
    .from(publishAttempts)
    .where(eq(publishAttempts.actionId, a.id))
    .orderBy(asc(publishAttempts.attemptNo));
  const events = await tx
    .select()
    .from(actionEvents)
    .where(eq(actionEvents.actionId, a.id))
    .orderBy(asc(actionEvents.seq));
  const openReconcile = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.actionId, a.id),
        eq(jobs.kind, "reconcile"),
        inArray(jobs.status, ["queued", "claimed"]),
      ),
    );
  // An attempt's outcome is the data of the execution event that left DISPATCHING (LEV-003 §2).
  const outcomeOf = new Map<number, "succeeded" | "failed" | "unknown">();
  for (const e of events) {
    const d = e.data as { attempt_no?: unknown; outcome?: unknown };
    if (
      e.axis === "execution" &&
      e.fromStatus === "DISPATCHING" &&
      typeof d.attempt_no === "number" &&
      typeof d.outcome === "string" &&
      outcomes.has(d.outcome)
    )
      outcomeOf.set(d.attempt_no, d.outcome as "succeeded" | "failed" | "unknown");
  }
  // Verification results: the rows cited by the latest verification event (LEV-003 §3), i.e.
  // the evidence behind the current verification status. Evidence is stored sanitised.
  const lastVerification = events.filter((e) => e.axis === "verification").at(-1);
  const cited = (lastVerification?.data as { results?: unknown } | undefined)?.results;
  // Only uuid-shaped ids reach the query (the trigger guarantees it; this keeps a bad row from
  // turning a read into a 500).
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const citedIds = Array.isArray(cited)
    ? cited.filter((x): x is string => typeof x === "string" && UUID.test(x))
    : [];
  const results =
    citedIds.length === 0
      ? []
      : await tx
          .select()
          .from(verificationResults)
          .where(
            and(
              eq(verificationResults.orgId, a.orgId),
              eq(verificationResults.actionId, a.id),
              inArray(verificationResults.id, citedIds),
            ),
          )
          .orderBy(asc(verificationResults.check), asc(verificationResults.id));
  const unknown = a.executionStatus === "UNKNOWN";
  return {
    schema: "levyrail.receipt.v1",
    action_id: a.id,
    workflow_id: a.workflowId,
    type: a.type,
    target: { site_id: a.siteId, post_id: a.postId, draft_version: a.draftVersion },
    snapshot: { schema: a.snapshotSchema, hash: a.snapshotHash, content: snap?.content ?? null },
    authorization: {
      status: a.authorizationStatus,
      expires_at: iso(a.expiresAt),
      approval:
        ap === undefined
          ? null
          : {
              decision: ap.p.decision === "reject" ? "reject" : "approve",
              snapshot_hash: ap.p.snapshotHash,
              approver: { user_id: ap.p.approverUserId, display_name: ap.name },
              decided_at: iso(ap.p.decidedAt),
            },
    },
    execution: {
      status: a.executionStatus,
      closed_at: a.closedAt === null ? null : iso(a.closedAt),
      reconciliation_pending: unknown && openReconcile.length > 0,
      manual_check_required: unknown && openReconcile.length === 0,
      attempts: attempts.map((x) => ({
        attempt_no: x.attemptNo,
        started_at: iso(x.startedAt),
        outcome: outcomeOf.get(x.attemptNo) ?? null,
      })),
    },
    verification: {
      status: a.verificationStatus,
      results: results.map((r) => ({
        result_id: r.id,
        check: r.check as "public_url" | "rest_readback",
        result: r.result as "pass" | "fail" | "unknown",
        checked_at: iso(r.checkedAt),
        evidence: r.evidence as Record<string, unknown>,
      })),
    },
    cost: costSection(currency, [
      {
        kind: "publish",
        operationId: null,
        costStatus: "NOT_APPLICABLE",
        amount: { state: "not_applicable", note: "no_per_publish_fee" },
      },
    ]),
    events: events.map((e) => ({
      seq: e.seq,
      axis: e.axis,
      from: e.fromStatus,
      to: e.toStatus,
      actor: { kind: e.actorKind, id: e.actorId },
      source: e.source,
      reason: e.reason,
      occurred_at: iso(e.occurredAt),
    })),
  };
}

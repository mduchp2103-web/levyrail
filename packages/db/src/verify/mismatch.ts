import { WEBHOOK_BODY_SCHEMA, webhookEventId } from "@levyrail/contracts/api";
import { desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { enqueueEvent } from "../events/outbox.js";
import { actions, verificationMismatches } from "../schema.js";

export type MismatchClaimedBy = "report" | "dispatch";

export interface VerificationMismatchInput {
  readonly actionId: string;
  /** The checks of this run whose result is `fail` (at least one). */
  readonly failedChecks: readonly string[];
  /** `seq` of the verification event the run has just written. */
  readonly verificationEventSeq: number;
}

/**
 * LEV-021 (f8 spec §3, §4): records that the run which has just ended FAILED contradicts a claim
 * of success, once per action, and queues the `action.verification_mismatch` event with it. Call
 * inside the `withOrg` transaction of the run, after its verification event: the row and the
 * event commit with the run or not at all. The database decides everything (tenant, state, whose
 * claim, the failed checks); see `record_verification_mismatch()` in migration 0073.
 *
 * The stored event is the `levyrail.webhook.v1` body without `receipt_url` (ADR-028 §2.3): the
 * address is never stored; the sender adds it from its app origin when it sends. A sandbox action
 * keeps its row (its receipt shows the mismatch) but stores no event: nothing outside the account
 * hears of a test (ADR-014), as for the other action events (ADR-028 slice 1).
 */
export async function recordVerificationMismatch(
  tx: Db,
  input: VerificationMismatchInput,
): Promise<"recorded" | "already_recorded" | "not_a_mismatch"> {
  if (input.failedChecks.length === 0) throw new RangeError("at least one failed check");
  if (!Number.isInteger(input.verificationEventSeq))
    throw new RangeError("verificationEventSeq must be an integer");
  const r: unknown = await tx.execute(
    sql`select record_verification_mismatch(${input.actionId}::uuid, ${sql.param([...input.failedChecks])}::text[], ${input.verificationEventSeq}::integer) as outcome`,
  );
  const outcome = (r as { rows: { outcome: string }[] }).rows[0]?.outcome;
  if (outcome === "already_recorded" || outcome === "not_a_mismatch") return outcome;
  if (outcome !== "recorded") throw new Error("record_verification_mismatch: unexpected answer");
  const [row] = await tx
    .select()
    .from(verificationMismatches)
    .where(eq(verificationMismatches.actionId, input.actionId));
  if (row === undefined) throw new Error("verification mismatch not readable after its insert");
  const [a] = await tx
    .select({ sandbox: actions.sandbox })
    .from(actions)
    .where(eq(actions.id, row.actionId));
  if (a === undefined) throw new Error("the action of a mismatch is not readable");
  if (a.sandbox) return "recorded";
  await enqueueEvent(
    tx,
    row.orgId,
    {
      schema: WEBHOOK_BODY_SCHEMA,
      id: webhookEventId("action.verification_mismatch", row.actionId),
      type: "action.verification_mismatch",
      occurred_at: row.recordedAt.toISOString(),
      action_id: row.actionId,
      claimed_by: row.claimedBy,
      // The contract bounds this list to 32 checks (`WebhookVerificationMismatch`, 4 KiB body).
      // A run's checks are the action's planned checks, far fewer today; a type that ever plans
      // more than 32 needs that bound raised first, or the sender refuses the body.
      failed_checks: row.failedChecks,
    },
    row.recordedAt,
  );
  return "recorded";
}

export interface VerificationMismatchRow {
  readonly id: string;
  readonly actionId: string;
  readonly claimedBy: MismatchClaimedBy;
  readonly failedChecks: string[];
  readonly recordedAt: Date;
  /** The action's verification status NOW: the row is history (f8 spec §3, §5). */
  readonly verificationStatus: string;
}

/** The org's mismatch rows, newest first; `since` is inclusive; `limit` 1 to 200. */
export async function listVerificationMismatches(
  tx: Db,
  o: { readonly since?: Date; readonly limit: number },
): Promise<VerificationMismatchRow[]> {
  if (!Number.isInteger(o.limit) || o.limit < 1 || o.limit > 200)
    throw new RangeError("limit must be an integer from 1 to 200");
  const rows = await tx
    .select({
      id: verificationMismatches.id,
      actionId: verificationMismatches.actionId,
      claimedBy: verificationMismatches.claimedBy,
      failedChecks: verificationMismatches.failedChecks,
      recordedAt: verificationMismatches.recordedAt,
      verificationStatus: actions.verificationStatus,
    })
    .from(verificationMismatches)
    .innerJoin(actions, eq(actions.id, verificationMismatches.actionId))
    .where(o.since === undefined ? undefined : gte(verificationMismatches.recordedAt, o.since))
    .orderBy(desc(verificationMismatches.recordedAt), desc(verificationMismatches.id))
    .limit(o.limit);
  return rows.map((r) => ({ ...r, claimedBy: r.claimedBy as MismatchClaimedBy }));
}

/**
 * The mismatch row of one action, for the receipt builder, which applies "only when the latest
 * run is FAILED and execution SUCCEEDED" itself (f8 spec §5).
 */
export async function readVerificationMismatch(
  tx: Db,
  actionId: string,
): Promise<{ claimedBy: MismatchClaimedBy; recordedAt: Date } | null> {
  const [row] = await tx
    .select({
      claimedBy: verificationMismatches.claimedBy,
      recordedAt: verificationMismatches.recordedAt,
    })
    .from(verificationMismatches)
    .where(eq(verificationMismatches.actionId, actionId));
  return row === undefined
    ? null
    : { claimedBy: row.claimedBy as MismatchClaimedBy, recordedAt: row.recordedAt };
}

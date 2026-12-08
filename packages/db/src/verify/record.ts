import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { actions, verificationResults } from "../schema.js";
import { settleConnectorObjects } from "../actions/connectors.js";
import { lockAction, transition } from "../actions/transitions.js";
import { contentErasedAt } from "../actions/erasure.js";
import { type HeldJob, finish } from "../jobs/outcome.js";

/** One check of one verifier run (LEV-003 spec §1.3, §3). */
export interface CheckOutcome {
  readonly check: "rest_readback" | "public_url" | "http_check" | "connector_read";
  readonly result: "pass" | "fail" | "unknown";
  /**
   * public_url and http_check: "dev_allowed" if any hop whose addresses all passed used the development
   * allowance, else "public"; absent when no hop passed the address checks.
   */
  readonly addressClass?: "public" | "dev_allowed";
  /** No secret, no page body: hashes, statuses, URL, markers, error code. */
  readonly evidence: Record<string, unknown>;
  readonly checkedAt: Date;
}

export type Verification = "VERIFIED" | "FAILED" | "UNKNOWN";

/** The plan of a `cms_post` action that stores none (0034: null = the two WordPress checks). */
export const WORDPRESS_PLAN = ["rest_readback", "public_url"] as const;

/**
 * ADR-001 §8 / ADR-001c §3, with the plan of 0034: VERIFIED only if every planned check passed
 * and none of its rows is anything else; FAILED if any check proves a wrong result; otherwise
 * UNKNOWN (missing marker, missing data, timeout, blocked host, network error). The database
 * rule (`check_verification_event`) decides again from the stored rows.
 */
export function conclude(
  checks: readonly CheckOutcome[],
  plan: readonly string[] = WORDPRESS_PLAN,
): Verification {
  if (checks.some((c) => c.result === "fail")) return "FAILED";
  const passed = (name: string) => {
    const rows = checks.filter((c) => c.check === name);
    return rows.length > 0 && rows.every((c) => c.result === "pass");
  };
  return plan.length > 0 && plan.every(passed) ? "VERIFIED" : "UNKNOWN";
}

/**
 * V3 of the verify job, one transaction under the live claim: every check is stored as a
 * verification_results row, then one verification event cites those rows, then the job ends.
 * The status therefore never changes without its stored evidence. A lost claim writes nothing.
 */
export async function recordVerification(
  db: Db,
  job: HeldJob,
  found: readonly CheckOutcome[],
  now: Date,
): Promise<Verification | "claim_lost"> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`select assert_job_claim(${job.jobId}::uuid, ${job.claimToken}::uuid, 'verify', ${job.actionId}::uuid, ${job.orgId}::uuid, ${now.toISOString()}::timestamptz)`,
      );
      await lockAction(tx, job.actionId);
      const [a] = await tx
        .select({
          status: actions.verificationStatus,
          plan: actions.plannedChecks,
          targetKind: actions.targetKind,
        })
        .from(actions)
        .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId)));
      if (a === undefined) throw new Error("action not found for its verify job");
      // One provider object verifies one action per org (F1 spec §4a.3): looked up before storing.
      const checks = await settleConnectorObjects(tx, job.orgId, job.actionId, found);
      const rows = await tx
        .insert(verificationResults)
        .values(
          checks.map((c) => ({
            orgId: job.orgId,
            actionId: job.actionId,
            jobId: job.jobId,
            check: c.check,
            result: c.result,
            addressClass: c.addressClass ?? null,
            evidence: c.evidence,
            checkedAt: c.checkedAt,
          })),
        )
        .returning({ id: verificationResults.id });
      const to = conclude(checks, a.plan ?? (a.targetKind === "cms_post" ? WORDPRESS_PLAN : []));
      await transition(
        tx,
        job.orgId,
        job.actionId,
        "verification",
        a.status,
        to,
        { kind: "system" },
        "verifier",
        now,
        null,
        { results: rows.map((r) => r.id) },
      );
      await tx.execute(sql`select finish_job(${job.jobId}::uuid, 'done', ${job.claimToken}::uuid)`);
      return to;
    });
  } catch (e) {
    for (let x: unknown = e; x instanceof Error; x = x.cause)
      if (x.message.includes("not a live")) return "claim_lost";
    throw e;
  }
}

/**
 * Ends the verify job of an action whose content was erased, with nothing read and nothing
 * stored (ADR-010 §2.4 point 1): verification stays as it is. Returns false when the org is not
 * erased (nothing done) and "claim_lost" when the claim is no longer this worker's.
 */
export async function endVerifyOfErased(
  db: Db,
  job: HeldJob,
  now: Date,
): Promise<boolean | "claim_lost"> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`select assert_job_claim(${job.jobId}::uuid, ${job.claimToken}::uuid, 'verify', ${job.actionId}::uuid, ${job.orgId}::uuid, ${now.toISOString()}::timestamptz)`,
      );
      if ((await contentErasedAt(tx, job.orgId)) === null) return false;
      await finish(tx, job);
      return true;
    });
  } catch (e) {
    for (let x: unknown = e; x instanceof Error; x = x.cause)
      if (x.message.includes("not a live")) return "claim_lost";
    throw e;
  }
}

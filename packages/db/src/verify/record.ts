import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { actions, verificationResults } from "../schema.js";
import { lockAction, transition } from "../actions/transitions.js";
import type { HeldJob } from "../jobs/outcome.js";

/** One check of one verifier run (LEV-003 spec §1.3, §3). */
export interface CheckOutcome {
  readonly check: "rest_readback" | "public_url";
  readonly result: "pass" | "fail" | "unknown";
  /**
   * public_url only: "dev_allowed" if any hop whose addresses all passed used the development
   * allowance, else "public"; absent when no hop passed the address checks.
   */
  readonly addressClass?: "public" | "dev_allowed";
  /** No secret, no page body: hashes, statuses, URL, markers, error code. */
  readonly evidence: Record<string, unknown>;
  readonly checkedAt: Date;
}

export type Verification = "VERIFIED" | "FAILED" | "UNKNOWN";

/**
 * ADR-001 §8 / ADR-001c §3: VERIFIED only if both checks pass; FAILED if any check proves a wrong
 * result; otherwise UNKNOWN (missing marker, missing data, timeout, blocked host, network error).
 */
export function conclude(checks: readonly CheckOutcome[]): Verification {
  if (checks.some((c) => c.result === "fail")) return "FAILED";
  const passed = (name: CheckOutcome["check"]) =>
    checks.some((c) => c.check === name && c.result === "pass");
  return passed("rest_readback") && passed("public_url") ? "VERIFIED" : "UNKNOWN";
}

/**
 * V3 of the verify job, one transaction under the live claim: every check is stored as a
 * verification_results row, then one verification event cites those rows, then the job ends.
 * The status therefore never changes without its stored evidence. A lost claim writes nothing.
 */
export async function recordVerification(
  db: Db,
  job: HeldJob,
  checks: readonly CheckOutcome[],
  now: Date,
): Promise<Verification | "claim_lost"> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`select assert_job_claim(${job.jobId}::uuid, ${job.claimToken}::uuid, 'verify', ${job.actionId}::uuid, ${job.orgId}::uuid, ${now.toISOString()}::timestamptz)`,
      );
      await lockAction(tx, job.actionId);
      const [a] = await tx
        .select({ status: actions.verificationStatus })
        .from(actions)
        .where(and(eq(actions.orgId, job.orgId), eq(actions.id, job.actionId)));
      if (a === undefined) throw new Error("action not found for its verify job");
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
      const to = conclude(checks);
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

import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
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
 * V3 of the verify job, under the live claim: `record_verification` (ADR-015 §2.1) stores every
 * check as a verification_results row, writes one verification event that cites those rows and
 * ends the job, in one transaction. The status therefore never changes without its stored
 * evidence. A lost claim writes nothing.
 *
 * The database reads the org and the action from the job row; `job.orgId` and `job.actionId` are
 * not sent. It also applies "one provider object verifies one action per org" (F1 spec §4a.3)
 * and concludes by the rule of `conclude`. Call it inside the org's session, as before.
 */
export async function recordVerification(
  db: Db,
  job: HeldJob,
  found: readonly CheckOutcome[],
  now: Date,
): Promise<Verification | "claim_lost"> {
  const checks = found.map((c) => ({
    check: c.check,
    result: c.result,
    address_class: c.addressClass ?? null,
    evidence: c.evidence,
    checked_at: c.checkedAt.toISOString(),
  }));
  try {
    return await db.transaction(async (tx) => {
      const r: unknown = await tx.execute(
        sql`select record_verification(${job.jobId}::uuid, ${job.claimToken}::uuid,
              ${JSON.stringify(checks)}::jsonb, ${now.toISOString()}::timestamptz) as verification`,
      );
      const to = (r as { rows: { verification: Verification }[] }).rows[0]?.verification;
      if (to === undefined) throw new Error("record_verification returned no row");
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

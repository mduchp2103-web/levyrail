import { sql } from "drizzle-orm";
import type { Db } from "../db.js";
import { contentErasedAt } from "../actions/erasure.js";
import { type HeldJob, finish } from "../jobs/outcome.js";
import { recordVerificationMismatch } from "./mismatch.js";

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
  /** connector_read only: the connector account the read was made with (ADR-037 §2). */
  readonly connectorAccountId?: string;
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
 *
 * A run that ends FAILED is then checked for a mismatch (f8 spec §3, LEV-021) in the same
 * transaction: an execution that SUCCEEDED by a report or a dispatch and is now proved wrong gets
 * its one `verification_mismatches` row and its `action.verification_mismatch` outbox event, or,
 * if anything fails, neither they nor the verification are stored.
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
    connector_account_id: c.connectorAccountId ?? null,
  }));
  try {
    return await db.transaction(async (tx) => {
      const r: unknown = await tx.execute(
        sql`select record_verification(${job.jobId}::uuid, ${job.claimToken}::uuid,
              ${JSON.stringify(checks)}::jsonb, ${now.toISOString()}::timestamptz) as verification`,
      );
      const to = (r as { rows: { verification: Verification }[] }).rows[0]?.verification;
      if (to === undefined) throw new Error("record_verification returned no row");
      if (to === "FAILED") await recordMismatchOfRun(tx, job.jobId);
      return to;
    });
  } catch (e) {
    for (let x: unknown = e; x instanceof Error; x = x.cause)
      if (x.message.includes("not a live")) return "claim_lost";
    throw e;
  }
}

/**
 * The facts of the run `record_verification` has just written, read from what it stored: the
 * action of the job row (not the caller's), the seq of that action's latest verification event,
 * and the checks of the rows that event cites whose result is `fail` (a pass the database turned
 * into `object_reused` included). `record_verification_mismatch` checks them again and decides.
 */
async function recordMismatchOfRun(tx: Db, jobId: string): Promise<void> {
  const r: unknown = await tx.execute(
    sql`select e.action_id, e.seq,
          coalesce((select array_agg(distinct v."check" order by v."check")
                      from verification_results v
                     where v.action_id = e.action_id and v.org_id = e.org_id and v.result = 'fail'
                       and v.job_id = j.id
                       and v.id::text in (select jsonb_array_elements_text(e.data->'results'))),
                   '{}'::text[]) as failed
          from jobs j
          join action_events e on e.action_id = j.action_id and e.org_id = j.org_id
         where j.id = ${jobId}::uuid and e.axis = 'verification'
         order by e.seq desc
         limit 1`,
  );
  const row = (r as { rows: { action_id: string; seq: number | string; failed: string[] }[] })
    .rows[0];
  if (row === undefined) throw new Error("the verification event of the run is not readable");
  // FAILED is concluded from at least one `fail` row; none would be a broken invariant.
  if (row.failed.length === 0) throw new Error("a FAILED run cites no failed check");
  await recordVerificationMismatch(tx, {
    actionId: row.action_id,
    failedChecks: row.failed,
    verificationEventSeq: Number(row.seq),
  });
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

/**
 * F16-52: ends the verify job of an action whose stored plan is not the plan this build computes
 * (proposed under an older build), with nothing read and nothing stored: verification stays as
 * it is (ADR-006 §7.2 item 6). Returns "claim_lost" when the claim is no longer this worker's.
 */
export async function endVerifyUnplanned(
  db: Db,
  job: HeldJob,
  now: Date,
): Promise<true | "claim_lost"> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(
        sql`select assert_job_claim(${job.jobId}::uuid, ${job.claimToken}::uuid, 'verify', ${job.actionId}::uuid, ${job.orgId}::uuid, ${now.toISOString()}::timestamptz)`,
      );
      await finish(tx, job);
      return true as const;
    });
  } catch (e) {
    for (let x: unknown = e; x instanceof Error; x = x.cause)
      if (x.message.includes("not a live")) return "claim_lost";
    throw e;
  }
}

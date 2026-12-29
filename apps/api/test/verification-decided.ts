// Test setup: a verification that is decided (state `done`, verdict VERIFIED) as the worker records it,
// not yet signed. A decided verification is one whose evidence-pack lists can be queued (0177
// `evidence_pack_signable`); an undecided one never queues a job, whatever a route does.
import { claimVerificationJobs, recordVerificationRead } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { expect } from "vitest";
import type { FreshPostgres } from "../../../packages/db/test/pg.js";
import type { Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";

const T1 = new Date("2026-12-24T12:00:03.120Z");

/** Creates a verification of `t` and records one passing read (setup only, triggers off for the update). */
export const decidedVerification = async (
  pgx: FreshPostgres,
  w: ReturnType<typeof verificationWorld>,
  t: Org,
): Promise<string> => {
  const { id } = await w.create(t);
  await pgx.admin.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.execute(
      sql`update verification_jobs set run_after = now() where verification_id = ${id}::uuid and status = 'queued'`,
    );
  });
  const job = (await claimVerificationJobs(pgx.worker, 100, 60)).find(
    (j) => j.verificationId === id,
  );
  if (job === undefined) throw new Error("no read job was claimed");
  const done = await recordVerificationRead(pgx.worker, job, {
    checks: [
      {
        check: "page_found",
        result: "pass",
        code: null,
        evidence: { title_sha256: "ab" },
        checkedAt: T1,
      },
    ],
    verdict: "VERIFIED",
    code: null,
    failed: null,
    matchedBy: "reported",
    objectKey: "obj-1",
  });
  expect(done.outcome).toBe("done");
  return id;
};

/** Removes the evidence-pack jobs a decision queued, so that a download's own request shows (setup only). */
export const clearPackJobs = (pgx: FreshPostgres, org: string) =>
  pgx.admin.transaction(async (tx) => {
    await tx.execute(sql`set local session_replication_role = replica`);
    await tx.execute(sql`delete from evidence_pack_sign_jobs where org_id = ${org}::uuid`);
  });

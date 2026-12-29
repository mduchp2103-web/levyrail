// F16-7: the turns of the pack queue (0204). The orgs that wait are found by their first queued job; an org
// whose queued jobs are all put off waits too when a claim of its own ran out. Real Postgres, two orgs.
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { claimEvidencePackSignJobs } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

describePg(
  "a pack claim that ran out in an org with nothing else due (F16-7, real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let [a, b] = ["", ""];
    const raw = (q: SQL) =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(q);
      });
    beforeAll(async () => {
      pgx = await freshPostgres();
      [a, b] = [await createOrg(pgx.admin, "lapsed-a"), await createOrg(pgx.admin, "lapsed-b")];
    });
    afterAll(async () => {
      await pgx.close();
    });
    const queue = (org: string, n: number, secondsAhead: number) =>
    raw(sql`insert into evidence_pack_sign_jobs (id, org_id, action_id, audience, run_after, created_at)
      select gen_random_uuid(), ${org}::uuid, gen_random_uuid(), 'private', now() + make_interval(secs => ${secondsAhead}), now()
        from generate_series(1, ${n})`); // prettier-ignore

    it("is taken again beside a long queue of another org, and the put off jobs are left", async () => {
      await queue(a, 1, -10);
      const [first] = await claimEvidencePackSignJobs(pgx.worker, 1, 60);
      expect(first?.orgId).toBe(a);
      await queue(a, 3, 3_600);
      await queue(b, 50, -9_000);
      await raw(sql`update evidence_pack_sign_jobs set lease_until = now() - interval '1 second'
      where id = ${first?.jobId ?? ""}::uuid`);
      const got = await claimEvidencePackSignJobs(pgx.worker, 5, 60);
      expect(got.filter((j) => j.orgId === a).map((j) => [j.jobId, j.claims])).toEqual([
        [first?.jobId, 2],
      ]);
      expect(got.filter((j) => j.orgId === b)).toHaveLength(4);
    });
  },
);

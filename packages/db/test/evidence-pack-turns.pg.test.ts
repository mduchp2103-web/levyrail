// F16-7: the pack queue is shared by every org. One org's many downloads, or a day's anchoring, do not hold
// back the one pack another org waits for. Seven orgs, real Postgres.
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { claimEvidencePackSignJobs } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

describePg("the turns of the orgs in the pack queue (F16-7, real Postgres)", () => {
  let pgx: FreshPostgres;
  const orgs: string[] = [];
  beforeAll(async () => {
    pgx = await freshPostgres();
    for (let i = 0; i < 7; i++) orgs.push(await createOrg(pgx.admin, `turn-${String(i)}`));
  });
  afterAll(async () => {
    await pgx.close();
  });
  /** A row set by hand: the guards and the reference checks are off, the claim itself reads no receipt. */
  const raw = (q: SQL) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });
  beforeEach(() => raw(sql`delete from evidence_pack_sign_jobs`));

  /** `n` due jobs of one org, the first `ago` seconds old, then one each second. */
  const queue = (org: string | undefined, n: number, ago: number) =>
    raw(sql`insert into evidence_pack_sign_jobs (id, org_id, action_id, audience, run_after, created_at)
      select gen_random_uuid(), ${org}::uuid, gen_random_uuid(), 'private', now() - make_interval(secs => ${ago} - i), now()
        from generate_series(0, ${n - 1}) i`);
  /** One pass: what it claimed, by org; the jobs are then done, as the worker's pass ends them. */
  const pass = async (limit = 5) => {
    const got = await claimEvidencePackSignJobs(pgx.worker, limit, 60);
    await raw(sql`update evidence_pack_sign_jobs
      set status = 'done', lease_until = null, claim_token = null where status = 'claimed'`);
    return got.map((j) => orgs.indexOf(j.orgId));
  };

  it("an org with one pack is served in the next pass, whatever another has queued", async () => {
    await queue(orgs[0], 300, 9_000);
    await queue(orgs[1], 1, 1);
    const got = await pass();
    expect(got).toHaveLength(5);
    expect(got.filter((o) => o === 1)).toHaveLength(1);
  });

  it("more waiting orgs than a pass has places: none waits until the others are done", async () => {
    for (let i = 0; i < 6; i++) await queue(orgs[i], 300, 9_000 + i);
    await queue(orgs[6], 1, 1);
    let passes = 1;
    while (!(await pass()).includes(6)) passes++;
    // five of seven are drawn in each pass: 40 without it have a chance of 1 in 10^21
    expect(passes).toBeLessThan(40);
  });

  it("within an org the oldest is first, and an org alone gets the whole pass", async () => {
    await queue(orgs[0], 12, 9_000);
    await raw(sql`update evidence_pack_sign_jobs set run_after = now() + interval '1 hour'
      where run_after = (select min(run_after) from evidence_pack_sign_jobs)`);
    expect(await pass()).toEqual([0, 0, 0, 0, 0]);
    const [r] = await queryRows<{ ok: boolean }>(pgx.admin, sql`select
      max(run_after) filter (where status = 'done') < min(run_after) filter (where status = 'queued') as ok
      from evidence_pack_sign_jobs`); // prettier-ignore
    expect(r?.ok).toBe(true);
    expect(await pass(100)).toHaveLength(6);
    expect(await pass()).toEqual([]); // the one of an hour ahead stays
  });

  it("two workers at once never take the same job, and a lapsed claim is taken again", async () => {
    for (const o of [0, 1, 2]) await queue(orgs[o], 20, 9_000);
    const got = (
      await Promise.all([1, 2, 3].map(() => claimEvidencePackSignJobs(pgx.worker, 5, 60)))
    ).flat();
    expect(new Set(got.map((j) => j.jobId)).size).toBe(got.length);
    await raw(sql`update evidence_pack_sign_jobs set lease_until = now() - interval '1 second'
      where id = ${got[0]?.jobId ?? ""}::uuid`);
    // one place for each of the three orgs: its own org's turn goes to the claim that ran out
    const again = await claimEvidencePackSignJobs(pgx.worker, 3, 60);
    expect(again.map((j) => [j.jobId, j.claims])).toContainEqual([got[0]?.jobId, 2]);
  });

  it("an org whose oldest jobs are locked by a change still gets its others", async () => {
    await queue(orgs[0], 30, 9_000);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(
        sql`select 1 from evidence_pack_sign_jobs order by run_after limit 12 for update`,
      );
      expect(await claimEvidencePackSignJobs(pgx.worker, 5, 60)).toHaveLength(5);
    });
  });

  it("six workers at once on one org's jobs: none comes back short", async () => {
    await queue(orgs[0], 200, 9_000);
    const got = await Promise.all(
      [1, 2, 3, 4, 5, 6].map(() => claimEvidencePackSignJobs(pgx.worker, 5, 60)),
    );
    expect(got.map((g) => g.length)).toEqual([5, 5, 5, 5, 5, 5]);
    expect(new Set(got.flat().map((j) => j.jobId)).size).toBe(30);
  });

  it("claims that ran out take their org's turns, not everyone's", async () => {
    await queue(orgs[0], 20, 9_000);
    expect(await claimEvidencePackSignJobs(pgx.worker, 20, 60)).toHaveLength(20);
    await raw(sql`update evidence_pack_sign_jobs set lease_until = now() - interval '1 second'`);
    await queue(orgs[1], 1, 1);
    const got = await claimEvidencePackSignJobs(pgx.worker, 5, 60);
    expect(got.map((j) => orgs.indexOf(j.orgId)).sort()).toEqual([0, 0, 0, 0, 1]);
  });
});

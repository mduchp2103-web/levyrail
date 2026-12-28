// REAL POSTGRES, C-6 (should-fix; R7-9): `claim_verification_job` took due read jobs across orgs
// in due order, so one org's earlier backlog filled every claim and another org's job waited behind
// it. The claim now takes each org's first due job, then each one's second, and so on; inside one
// org the due order is unchanged. Two tenants, each with its own accounts and keys.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CreateVerificationInput,
  claimVerificationJobs,
  createVerification,
  uuidv7,
  withOrg,
} from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { H, type Org, verificationWorld } from "./verification-fixtures.js";

describePg("C-6: one org's verification backlog does not fill every claim (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "C6");
  });
  afterAll(async () => {
    await pgx.close();
  });

  const input = (o: Org): CreateVerificationInput => ({
    id: uuidv7(),
    orgId: o.org,
    agentId: o.agent,
    apiKeyId: o.keys[0],
    userId: null,
    type: "notion.create_page",
    provider: "notion",
    accountId: o.notion,
    objectId: `obj-${randomUUID()}`,
    since: new Date(Date.now() - 60_000),
    tier: "lite",
    wait: "async",
    external: { source: "n8n" },
    idempotencyKey: `k-${randomUUID()}`,
    requestSha256: H,
    expectedSha256: H,
    payload: { title: "c6" },
    maxPerDay: 1_000_000,
  });
  /** `n` read jobs of `o`, due `ago` before now. */
  const jobs = async (o: Org, n: number, ago: string) => {
    for (let i = 0; i < n; i++) {
      const v = input(o);
      await withOrg(pgx.app, o.org, (tx) => createVerification(tx, v));
    }
    await queryRows(
      pgx.admin,
      sql`update verification_jobs set run_after = now() - ${ago}::interval where org_id = ${o.org}::uuid`,
    );
  };

  it("an org with 6 earlier jobs and one with 1 later job: a claim of 3 has both", async () => {
    const [a, b] = await w.pair();
    await jobs(a, 6, "10 minutes");
    await jobs(b, 1, "1 minute");
    const claimed = await claimVerificationJobs(pgx.worker, 3, 60);
    expect(claimed).toHaveLength(3);
    expect(claimed.filter((j) => j.orgId === b.org)).toHaveLength(1);
    expect(claimed.filter((j) => j.orgId === a.org)).toHaveLength(2);
    // The rest is still there, in A's due order, for the next claims.
    const rest = await claimVerificationJobs(pgx.worker, 10, 60);
    expect(rest.map((j) => j.orgId)).toEqual([a.org, a.org, a.org, a.org]);
  });
  it("four orgs with earlier jobs and a fifth with a later one: the fifth is in the first two claims of 3", async () => {
    const orgs: Org[] = [];
    for (let i = 0; i < 2; i++) orgs.push(...(await w.pair()));
    for (const o of orgs) await jobs(o, 3, "10 minutes");
    const [late] = await w.pair();
    await jobs(late, 1, "1 minute");
    const claimed = [
      ...(await claimVerificationJobs(pgx.worker, 3, 60)),
      ...(await claimVerificationJobs(pgx.worker, 3, 60)),
    ];
    expect(claimed.filter((j) => j.orgId === late.org)).toHaveLength(1);
    expect(new Set(claimed.map((j) => j.orgId)).size).toBe(5);
  });
});

// REAL POSTGRES: finding C-6. claim_verification_job (body of 0198) serves due jobs strictly by
// run_after, so one org with a backlog makes every other org wait. The claim now takes turns by
// org, remembered in org_claim_turns (lane 'verification'): never claimed first, then the oldest
// last_claimed_at, one job per org per round. Claims see every org's jobs, so each case starts from
// an empty due queue and uses orgs of its own.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

describePg("claim_verification_job takes turns by org (C-6, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  /** The orgs the first case claimed for, and one that existed then and was never claimed. */
  let servedFirst: string[] = [];

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "C6t");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** Finishes jobs as the owner (triggers off: only the worker's record would do it). */
  const finish = (jobId?: string) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update verification_jobs set status = 'done', lease_until = null, claim_token = null
            where status in ('queued', 'claimed')
              and (${jobId ?? null}::uuid is null or id = ${jobId ?? null}::uuid)`,
      );
    });
  beforeEach(async () => {
    await finish();
  });

  /** `count` verifications of `org`, one after the other, so run_after follows the order. */
  const backlog = async (org: Org, count: number): Promise<string[]> => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) ids.push((await w.create(org)).id);
    return ids;
  };
  const turns = () =>
    queryRows<{ lane: string; org_id: string; last_claimed_at: unknown }>(
      pgx.admin,
      sql`select lane, org_id, last_claimed_at from org_claim_turns order by lane, org_id`,
    );
  const sqlState = async (run: Promise<unknown>): Promise<string | undefined> => {
    try {
      await run;
    } catch (err) {
      for (let e: unknown = err; e instanceof Error; e = e.cause) {
        const { code } = e as Error & { code?: string };
        if (code !== undefined) return code;
      }
      throw err;
    }
    return undefined;
  };

  it("an org with one new job is served within two claims, ahead of another org's older backlog", async () => {
    const [a, b] = await w.pair();
    await backlog(a, 4);
    await backlog(b, 1);

    const got: string[] = [];
    for (let i = 0; i < 3; i++) {
      const claimed = await w.claim(1, 60);
      expect(claimed).toHaveLength(1);
      got.push(claimed[0]?.org_id ?? "");
    }

    expect(got.slice(0, 2).sort()).toEqual([a.org, b.org].sort());
    expect(got[2]).toBe(a.org);
    servedFirst = [a.org, b.org];
  });

  it("the stored turns hold only claimed orgs, and no runtime role can read them", async () => {
    const [idle] = await w.pair();

    const stored = await turns();
    expect(stored.map((r) => r.lane)).toEqual(["verification", "verification"]);
    expect(stored.map((r) => r.org_id).sort()).toEqual([...servedFirst].sort());
    expect(stored.map((r) => r.org_id)).not.toContain(idle.org);
    expect(stored.every((r) => r.last_claimed_at !== null)).toBe(true);

    const read = sql`select * from org_claim_turns`;
    const asAuth: Promise<unknown> = pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local role levyrail_auth`);
      await tx.execute(read);
    });
    expect(await sqlState(asAuth)).toBe("42501");
    expect(await sqlState(queryRows(pgx.app, read))).toBe("42501");
    expect(await sqlState(queryRows(pgx.worker, read))).toBe("42501");
  });

  it("one claim of three gives each of three orgs its oldest job, not three jobs of the biggest backlog", async () => {
    const [a, b] = await w.pair();
    const [c] = await w.pair();
    const [oldestA] = await backlog(a, 3);
    const [onlyB] = await backlog(b, 1);
    const [onlyC] = await backlog(c, 1);

    const claimed = await w.claim(3, 60);

    expect(claimed.map((j) => j.org_id).sort()).toEqual([a.org, b.org, c.org].sort());
    expect(claimed.map((j) => j.verification_id).sort()).toEqual([oldestA, onlyB, onlyC].sort());
  });

  it("an org's turn is remembered after its job is finished and no longer holds a lease", async () => {
    const [a, b] = await w.pair();
    await backlog(a, 2);
    const [first] = await w.claim(1, 60);
    expect(first?.org_id).toBe(a.org);
    await finish(first?.job_id);

    // A's second job is older than B's only one, but A has had its turn and B has not.
    await backlog(b, 1);
    const next = await w.claim(1, 60);

    expect(next.map((j) => j.org_id)).toEqual([b.org]);
  });

  it("eight claims in parallel over three orgs take eight different jobs and none comes back empty", async () => {
    for (let round = 0; round < 3; round++) {
      await finish();
      const [a, b] = await w.pair();
      const [c] = await w.pair();
      await backlog(a, 4);
      await backlog(b, 3);
      await backlog(c, 1);

      const claims = await Promise.all(Array.from({ length: 8 }, () => w.claim(1, 60)));

      expect(claims.map((x) => x.length)).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
      expect(new Set(claims.flat().map((j) => j.job_id)).size).toBe(8);
      const stored = (await turns()).filter((r) => r.lane === "verification");
      expect(stored.map((r) => r.org_id)).toEqual(expect.arrayContaining([a.org, b.org, c.org]));
    }
  }, 60_000);
});

// REAL POSTGRES: review findings on the C-6 claim (0206). Claimers in parallel cannot see each
// other's uncommitted turn rows, so claims must serialise; a waiting claimer must see the first
// one's turns and stamp its own after it. Claims see every org's jobs, so each case starts from an
// empty due queue and uses orgs of its own.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

describePg("claim_verification_job under parallel claimers (C-6, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "C6u");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** Changes jobs as the owner (triggers off: only the worker or the clock would do it). */
  const asOwner = (statement: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(statement);
    });
  beforeEach(async () => {
    await asOwner(
      sql`update verification_jobs set status = 'done', lease_until = null, claim_token = null
          where status in ('queued', 'claimed')`,
    );
  });

  const backlog = async (org: Org, count: number): Promise<string[]> => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) ids.push((await w.create(org)).id);
    return ids;
  };
  const threeOrgs = async (): Promise<[Org, Org, Org]> => {
    const [a, b] = await w.pair();
    const [c] = await w.pair();
    return [a, b, c];
  };
  /** The jobs of `ids` due again and never claimed, and no org with a turn. */
  const rewind = async (ids: string[]) => {
    await asOwner(
      sql`update verification_jobs set status = 'queued', lease_until = null, claim_token = null,
            claims = 0 where verification_id in ${ids}`,
    );
    await queryRows(pgx.admin, sql`delete from org_claim_turns`);
  };

  it("three claims of one in parallel take one job of each of three orgs, every time", async () => {
    const [a, b, c] = await threeOrgs();
    const ids = [...(await backlog(a, 50)), ...(await backlog(b, 1)), ...(await backlog(c, 1))];
    const want = [a.org, b.org, c.org].sort();

    for (let round = 0; round < 20; round++) {
      await rewind(ids);
      const claims = await Promise.all([w.claim(1, 60), w.claim(1, 60), w.claim(1, 60)]);
      expect(
        claims
          .flat()
          .map((j) => j.org_id)
          .sort(),
        `round ${String(round)}`,
      ).toEqual(want);
    }
  }, 60_000);

  it("claims of several jobs in parallel do not deadlock on the turn rows", async () => {
    const [a, b, c] = await threeOrgs();
    const ids = [...(await backlog(a, 8)), ...(await backlog(b, 8)), ...(await backlog(c, 8))];

    for (let round = 0; round < 20; round++) {
      await rewind(ids);
      // Turns in an order of their own each round, so rounds lock the rows in different orders.
      await w.claim((round % 2) + 1, 60);
      const claims = await Promise.all(Array.from({ length: 6 }, () => w.claim(4, 60)));
      expect(new Set(claims.flat().map((j) => j.job_id)).size).toBe(claims.flat().length);
    }
  }, 60_000);

  it("a claimer waits for the claim before it, and stamps its turn after the wait", async () => {
    const [a] = await threeOrgs();
    await backlog(a, 1);
    let settled = false;
    let claim: ReturnType<typeof w.claim> | undefined;
    let released = "";

    await pgx.admin.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(pg_catalog.hashtext('claim:verification'))`,
      );
      claim = w.claim(1, 60);
      void claim.then(
        () => (settled = true),
        () => (settled = true),
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false);
      const [t] = await queryRows<{ at: string }>(tx, sql`select clock_timestamp()::text as at`);
      released = t?.at ?? "";
    });

    expect((await claim)?.map((j) => j.org_id)).toEqual([a.org]);
    const [turn] = await queryRows<{ after: boolean }>(
      pgx.admin,
      sql`select last_claimed_at >= ${released}::timestamptz as after
          from org_claim_turns where org_id = ${a.org}::uuid`,
    );
    expect(turn?.after).toBe(true);
  });

  /** The jobs of `ids` claimed five times: the next claim that meets one gives it up. */
  const exhaust = (ids: string[]) =>
    asOwner(sql`update verification_jobs set claims = 5 where verification_id in ${ids}`);
  const givenUp = async (ids: string[]): Promise<number> => {
    const [r] = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*) as n from verification_jobs
          where verification_id in ${ids} and status = 'cancelled'`,
    );
    return Number(r?.n);
  };

  it("one claim handles at most its limit of jobs, give-ups included", async () => {
    const [a, b] = await w.pair();
    const spent = await backlog(a, 3);
    await backlog(b, 1);
    await exhaust(spent);

    const claimed = await w.claim(2, 60);

    expect(claimed.length + (await givenUp(spent))).toBe(2);
    expect(claimed.map((j) => j.org_id)).toEqual([b.org]);
  });

  it("a give-up uses the org's turn, so another org is not made to wait for all of them", async () => {
    const [a, b] = await w.pair();
    await backlog(b, 1);
    expect((await w.claim(1, 60)).map((j) => j.org_id)).toEqual([b.org]);
    const spent = await backlog(a, 3);
    await exhaust(spent);
    await backlog(b, 1);

    // A has not had a turn, so it goes first: one of its jobs is given up.
    expect(await w.claim(1, 60)).toEqual([]);
    expect((await w.claim(1, 60)).map((j) => j.org_id)).toEqual([b.org]);
    expect(await givenUp(spent)).toBe(1);
  });

  it("a limit above the number of orgs takes a job of each first, then more rounds", async () => {
    const [a, b] = await w.pair();
    const ofA = await backlog(a, 3);
    const ofB = await backlog(b, 1);

    const claimed = await w.claim(4, 60);

    expect(
      claimed
        .slice(0, 2)
        .map((j) => j.verification_id)
        .sort(),
    ).toEqual([ofA[0], ofB[0]].sort());
    expect(claimed.slice(2).map((j) => j.verification_id)).toEqual(ofA.slice(1));
  });
});

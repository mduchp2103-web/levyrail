// REAL POSTGRES: F16-48 + L1-1 (0195). An org whose own site reads are slow has its site-reading
// jobs (dispatch, reconcile, verify) handed out after every other due job while it is slow; the
// note is the worker's, about a job it holds, and the org is that job's own. Two orgs, two sites
// each; B's note never moves A's jobs and no runtime role reads the table.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { claimJobs, cmsSites, jobs, noteSiteRead, withOrg } from "../src/index.js";
import { T0, type Tenant, action, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const at = (s: number) => new Date(T0.getTime() + s * 1000);
type K = "A" | "B";

describePg("org_site_slowness and claim order (0195, real Postgres)", () => {
  let pgx: FreshPostgres;
  const ten = {} as Record<K, Tenant>;
  const wfs = {} as Record<K, { id: string; postId: string }[]>;
  const used = { A: 0, B: 0 };
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 24, org));
      await pgx.admin.insert(cmsSites).values({
        orgId: org,
        kind: "wordpress",
        baseUrl: `https://second-${k.toLowerCase()}.example`,
        credentialRef: "WP_DEMO",
      });
      wfs[k] = [];
      for (let i = 0; i < 24; i++)
        wfs[k].push(await withOrg(pgx.app, org, (tx) => workflow(tx, ten[k], `w${String(i)}`)));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A queued job of `kind` for a fresh action of org `k`, due at `runAfter`. */
  const job = async (k: K, kind: "verify" | "dispatch" | "expire", runAfter: Date) => {
    const w = wfs[k][used[k]++];
    if (w === undefined) throw new Error("out of workflows");
    const a = await withOrg(pgx.app, ten[k].org, (tx) => action(tx, ten[k], w, `j${String(n++)}`));
    const [j] = await pgx.admin
      .insert(jobs)
      .values({ orgId: ten[k].org, kind, actionId: a.id, runAfter })
      .returning();
    return j?.id ?? "";
  };
  /** Ends every open job (the guard of jobs lets a change through only with job_change on). */
  const clear = () =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`select set_config('levyrail.job_change', 'on', true)`);
      await tx.execute(
        sql`update jobs set status = 'done', lease_until = null, claim_token = null where status <> 'done'`,
      );
    });
  const row = async (k: K) => {
    const [r] = await queryRows<{ until: Date | string; strikes: number }>(
      pgx.admin,
      sql`select slow_until as until, strikes from org_site_slowness where org_id = ${ten[k].org}::uuid`,
    );
    return r === undefined ? undefined : { until: new Date(r.until), strikes: r.strikes };
  };
  /** Claims one due job of org `k` and kind `kind` alone, at `now`. */
  const holdOne = async (k: K, kind: "verify" | "expire", now: Date) => {
    await clear();
    const id = await job(k, kind, at(-1));
    const [c] = await claimJobs(pgx.worker, now, 60, 1, [kind]);
    expect(c?.jobId).toBe(id);
    return c ?? { jobId: "", claimToken: "" };
  };
  const failure = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      for (let x: unknown = e; x instanceof Error; x = x.cause) {
        const code = (x as { code?: string }).code;
        if (code !== undefined) return `${code} ${x.message}`;
      }
      return String(e);
    }
    return "succeeded";
  };

  it("note_site_read: the worker's alone, about a job it holds; the org is that job's; the kinds are closed", async () => {
    const held = await holdOne("A", "verify", at(0));
    expect(await noteSiteRead(pgx.worker, held, true, at(0), 60)).toEqual(at(60));
    expect(await row("A")).toMatchObject({ strikes: 1 });
    expect(await row("B")).toBeUndefined();
    // Another claim token, an unheld job, a kind that reads no site: refused, nothing written.
    expect(
      await failure(noteSiteRead(pgx.worker, { ...held, claimToken: held.jobId }, true, at(0), 60)),
    ).toMatch(/^P0002 .*no job held with this claim/);
    const expire = await holdOne("B", "expire", at(0));
    expect(await failure(noteSiteRead(pgx.worker, expire, true, at(0), 60))).toMatch(
      /^23514 .*a expire job reads no site/,
    );
    expect(await row("B")).toBeUndefined();
    // The app role (the API's) can neither call it nor read the table, in any org's session.
    const again = await holdOne("A", "verify", at(0));
    expect(await failure(noteSiteRead(pgx.app, again, true, at(0), 60))).toMatch(/^42501 /);
    for (const k of ["A", "B"] as const)
      expect(
        await failure(
          withOrg(pgx.app, ten[k].org, (tx) => tx.execute(sql`select * from org_site_slowness`)),
        ),
      ).toMatch(/^42501 /);
  });

  it("backoff: lease x 2^strikes, at most one hour; one fast read resets it", async () => {
    await pgx.admin.execute(sql`delete from org_site_slowness`);
    const held = await holdOne("B", "verify", at(0));
    const untils: (Date | null)[] = [];
    for (let i = 0; i < 5; i++) untils.push(await noteSiteRead(pgx.worker, held, true, at(0), 600));
    expect(untils).toEqual([at(600), at(1200), at(2400), at(3600), at(3600)]);
    // A fast read: strikes 0, and the org is not slow from now on.
    expect(await noteSiteRead(pgx.worker, held, false, at(10), 600)).toBeNull();
    expect(await row("B")).toEqual({ until: at(10), strikes: 0 });
    expect(await noteSiteRead(pgx.worker, held, true, at(20), 600)).toEqual(at(620));
    // Strikes are forgotten after an hour of quiet past slow_until (here T0 + 3620 s, the cap):
    // one second short of it the backoff still holds; past it, back to one lease.
    for (let i = 0; i < 3; i++) await noteSiteRead(pgx.worker, held, true, at(20), 600);
    expect(await row("B")).toEqual({ until: at(3620), strikes: 4 });
    expect(await noteSiteRead(pgx.worker, held, true, at(7220), 600)).toEqual(at(10820));
    expect(await row("B")).toMatchObject({ strikes: 5 });
    expect(await noteSiteRead(pgx.worker, held, true, at(10820 + 3601), 600)).toEqual(
      at(10820 + 3601 + 600),
    );
    expect(await row("B")).toMatchObject({ strikes: 1 });
  });

  it("claim order: a slow org's fresh site jobs go last; its other kinds, its old jobs and the other org are not moved", async () => {
    await pgx.admin.execute(sql`delete from org_site_slowness`);
    const held = await holdOne("A", "verify", at(0));
    await noteSiteRead(pgx.worker, held, true, at(0), 60); // A slow until T0+60
    await clear();
    const aVerify = await job("A", "verify", at(0));
    const aExpire = await job("A", "expire", at(0));
    const bVerify = await job("B", "verify", at(5));
    const order = (await claimJobs(pgx.worker, at(10), 60, 10, ["verify", "expire"])).map(
      (c) => c.jobId,
    );
    // A's expire job is not a site read; B is not slow; A's verify waits behind both.
    expect(order).toEqual([aExpire, bVerify, aVerify]);

    // B slow as well: B's note never moves A's other kinds, and the age bound lifts a job that
    // has waited two leases (120 s) already.
    const heldB = await holdOne("B", "verify", at(10));
    await noteSiteRead(pgx.worker, heldB, true, at(10), 60); // B slow until T0+70
    await clear();
    const aOld = await job("A", "verify", at(-200));
    const bFresh = await job("B", "verify", at(0));
    const aExp2 = await job("A", "expire", at(5));
    const order2 = (await claimJobs(pgx.worker, at(20), 60, 10, ["verify", "expire"])).map(
      (c) => c.jobId,
    );
    expect(order2).toEqual([aOld, aExp2, bFresh]);

    // Once slow_until has passed, the order is run_after again.
    await clear();
    const a3 = await job("A", "verify", at(100));
    const b3 = await job("B", "verify", at(101));
    const order3 = (await claimJobs(pgx.worker, at(110), 60, 10, ["verify"])).map((c) => c.jobId);
    expect(order3).toEqual([a3, b3]);
  });
});

// REAL POSTGRES: migration 0026 (issue #208). A SECURITY DEFINER function must not resolve a
// table through pg_temp, where the runtime role can create objects. Two tenants, two sites.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, claimJobs, jobs, withOrg } from "../src/index.js";
import { type Tenant, action, authorize, queue, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

describePg("SECURITY DEFINER functions and pg_temp (0026, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("every SECURITY DEFINER function of schema public pins a search_path that ends with pg_temp", async () => {
    const fns = await queryRows<{ sig: string; config: string[] | null }>(
      pgx.admin,
      sql`select p.oid::regprocedure::text as sig, p.proconfig::text[] as config
          from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef order by 1`,
    );
    expect(fns.length).toBeGreaterThan(20);
    const bad = fns.filter((f) => {
      const path = (f.config ?? []).find((c) => c.startsWith("search_path="));
      return path === undefined || !/(=|,\s*)pg_temp$/.test(path) || /pg_temp\s*,/.test(path);
    });
    expect(bad.map((f) => f.sig)).toEqual([]);
  });

  it("claim_jobs ignores a temporary view named jobs and runs nothing of the caller's as its owner", async () => {
    // Both tenants have a real queued dispatch job.
    for (const k of ["A", "B"] as const)
      await withOrg(app, ten[k].org, async (tx) => {
        const a = await action(tx, ten[k], await workflow(tx, ten[k], "w"), "a");
        await authorize(tx, ten[k], a);
        await queue(tx, ten[k], a);
      });
    const owner = (await queryRows<{ u: string }>(pgx.admin, sql`select current_user as u`))[0]?.u;
    const seen = await app.transaction(async (tx) => {
      await tx.execute(sql`create temp table who_ran (who text) on commit drop`);
      await tx.execute(
        sql`create function pg_temp.who() returns boolean language plpgsql as
            $f$ begin insert into who_ran values (current_user); return true; end $f$`,
      );
      await tx.execute(sql`create temp table jobs_t as select * from public.jobs with no data`);
      await tx.execute(
        sql`insert into jobs_t (id, org_id, kind, action_id, status, run_after, claims, created_at)
            values (gen_random_uuid(), ${ten.A.org}, 'dispatch', gen_random_uuid(), 'queued', now() - interval '1 hour', 0, now())`,
      );
      await tx.execute(sql`create temp view jobs as select * from jobs_t where pg_temp.who()`);
      const claimed = await claimJobs(tx, new Date("2028-01-01T00:00:00Z"), 30, 10);
      const ran = await queryRows<{ who: string }>(tx, sql`select who from who_ran`);
      await tx.execute(sql`drop view pg_temp.jobs`);
      await tx.execute(sql`drop function pg_temp.who()`);
      await tx.execute(sql`drop table jobs_t`);
      return { claimed, ran: ran.map((r) => r.who) };
    });
    expect(seen.ran).not.toContain(owner);
    expect(seen.ran).toEqual([]);
    // What was claimed are the two real jobs, one per tenant, not the forged row.
    const real = await pgx.admin.select({ id: jobs.id, org: jobs.orgId }).from(jobs);
    expect(seen.claimed.map((j) => j.jobId).sort()).toEqual(real.map((j) => j.id).sort());
    expect(new Set(real.map((j) => j.org))).toEqual(new Set([ten.A.org, ten.B.org]));
  });
});

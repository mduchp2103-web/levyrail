// REAL POSTGRES: migration 0026 (issue #208). A SECURITY DEFINER function must not resolve a
// table through pg_temp, where the runtime role can create objects. Two tenants, two sites.
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  claimJobs,
  jobs,
  publishAttempts,
  withOrg,
} from "../src/index.js";
import * as schema from "../src/schema.js";
import { type Tenant, action, authorize, queue, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("SECURITY DEFINER functions and pg_temp (0026, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 6, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("every function of schema public that is SECURITY DEFINER or sets a search_path uses a reviewed, exact one", async () => {
    // pg_temp must be listed, and last: unlisted it is searched first. `pg_catalog, pg_temp`
    // (no public) is allowed only for the functions named here, whose bodies name no public
    // relation unqualified. An INVOKER function with its own SET is included: its setting
    // overrides the caller's, also when it runs as the owner inside a definer function.
    const FULL = "search_path=pg_catalog, public, pg_temp";
    const CATALOG_ONLY = "search_path=pg_catalog, pg_temp";
    const catalogOnly = ["action_evidence_level(text,text,text)", "levyrail_schema_version()"];
    const fns = await queryRows<{ sig: string; definer: boolean; config: string[] | null }>(
      pgx.admin,
      sql`select p.oid::regprocedure::text as sig, p.prosecdef as definer, p.proconfig::text[] as config
          from pg_proc p
          where p.pronamespace = 'public'::regnamespace
            and (p.prosecdef or exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%'))
          order by 1`,
    );
    expect(fns.filter((f) => f.definer).length).toBeGreaterThan(20);
    const bad = fns.filter((f) => {
      const paths = (f.config ?? []).filter((c) => c.startsWith("search_path="));
      const want = catalogOnly.includes(f.sig) ? CATALOG_ONLY : FULL;
      return paths.length !== 1 || paths[0] !== want;
    });
    expect(bad.map((f) => `${f.sig} ${(f.config ?? []).join(";")}`)).toEqual([]);
    const elsewhere = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
          where p.prosecdef and ns.nspname not in ('public', 'pg_catalog', 'information_schema')`,
    );
    expect(elsewhere[0]?.n).toBe("0");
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

  /** Runs `attack` as the app role in one session with a recorder of who executed pg_temp.who(). */
  // A NEW session each time: plpgsql caches a function's plans per session, so a session that
  // already ran a function keeps the names it resolved then. An attacker simply connects afresh.
  const withRecorder = async <T>(org: string | null, attack: (tx: Db) => Promise<T>) => {
    const client = new pg.Client(pgx.adminPool.options);
    await client.connect();
    await client.query("set role levyrail_app");
    try {
      return await recorded(drizzle(client, { schema }) as unknown as Db, org, attack);
    } finally {
      await client.end();
    }
  };
  const recorded = <T>(fresh: Db, org: string | null, attack: (tx: Db) => Promise<T>) =>
    fresh.transaction(async (tx) => {
      if (org !== null) await tx.execute(sql`select set_config('app.org_id', ${org}, true)`);
      await tx.execute(sql`create temp table who_ran (who text) on commit drop`);
      await tx.execute(sql`grant insert on who_ran to public`);
      await tx.execute(
        sql`create function pg_temp.who() returns boolean language plpgsql as
            $f$ begin insert into who_ran values (current_user); return true; end $f$`,
      );
      let out: T | undefined;
      let error = "";
      await tx.execute(sql`savepoint attack`);
      try {
        out = await attack(tx);
      } catch (err) {
        for (let e: unknown = err; e instanceof Error; e = e.cause) error += `${e.message}\n`;
        await tx.execute(sql`rollback to savepoint attack`);
      }
      const ran = (await queryRows<{ who: string }>(tx, sql`select who from who_ran`)).map(
        (r) => r.who,
      );
      await tx.execute(sql`drop function pg_temp.who() cascade`);
      return { out, error, ran };
    });
  const ownerName = async () =>
    (await queryRows<{ u: string }>(pgx.admin, sql`select current_user as u`))[0]?.u;

  it("an expired dispatch lease: the trigger fired inside claim_jobs does not read a temporary pg_class", async () => {
    // check_event_org_visible (0024) names pg_class and pg_roles; inside claim_jobs it runs as
    // the owner. A real lease expiry with an attempt: the action must still become UNKNOWN.
    const t = ten.A;
    const a = await withOrg(app, t.org, async (tx) => {
      const row = await action(tx, t, await workflow(tx, t, "lease"), "lease");
      await authorize(tx, t, row);
      await queue(tx, t, row);
      return row;
    });
    const t1 = new Date("2029-01-01T00:00:00Z");
    const mine = (await claimJobs(app, t1, 30, 50)).find((j) => j.actionId === a.id);
    expect(mine).toBeDefined();
    await withOrg(app, t.org, async (tx) => {
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId: a.id,
        axis: "execution",
        fromStatus: "QUEUED",
        toStatus: "DISPATCHING",
        actorKind: "system",
        source: "dispatch",
        occurredAt: t1,
      });
      await tx.insert(publishAttempts).values({
        orgId: t.org,
        actionId: a.id,
        attemptNo: 1,
        siteId: t.site,
        postId: a.postId ?? "",
        snapshotHash: a.snapshotHash,
        startedAt: t1,
      });
    });
    const seen = await withRecorder(null, async (tx) => {
      await tx.execute(
        sql`create temp view pg_class as
            select c.oid, c.relowner from pg_catalog.pg_class c where pg_temp.who()`,
      );
      return claimJobs(tx, new Date("2029-01-02T00:00:00Z"), 30, 50);
    });
    expect(seen.error).toBe("");
    expect(seen.ran).not.toContain(await ownerName());
    expect(seen.ran).toEqual([]);
    const [after] = await pgx.admin.select().from(actions).where(eq(actions.id, a.id));
    expect(after?.executionStatus).toBe("UNKNOWN");
  });

  it("a temporary pg_roles does not switch off the visibility check: tenant A still learns nothing of B", async () => {
    const b = await withOrg(app, ten.B.org, async (tx) =>
      action(tx, ten.B, await workflow(tx, ten.B, "vis"), "vis"),
    );
    const seen = await withRecorder(ten.A.org, async (tx) => {
      await tx.execute(
        sql`create temp table pg_roles as
            select 'levyrail_app'::name as rolname, true as rolsuper, true as rolbypassrls`,
      );
      await tx.insert(actionEvents).values({
        orgId: ten.B.org,
        actionId: b.id,
        axis: "execution",
        fromStatus: "QUEUED",
        toStatus: "DISPATCHING",
        actorKind: "system",
        source: "dispatch",
        occurredAt: new Date(),
      });
    });
    expect(seen.error).toMatch(/row-level security/);
    expect(seen.error).not.toMatch(/NOT_STARTED|is not allowed|, not /);
  });

  it("org_of is not callable by the runtime role: no cross-tenant lookup, no temporary relation", async () => {
    const b = await withOrg(app, ten.B.org, async (tx) =>
      action(tx, ten.B, await workflow(tx, ten.B, "orgof"), "orgof"),
    );
    const lookup = await withRecorder(ten.A.org, (tx) =>
      queryRows<{ o: string | null }>(tx, sql`select org_of('actions', ${b.id}::uuid) as o`),
    );
    expect(lookup.error).toMatch(/permission denied/);
    expect(lookup.out).toBeUndefined();
    const temp = await withRecorder(ten.A.org, async (tx) => {
      await tx.execute(
        sql`create temp view evil as select gen_random_uuid() as id, null::uuid as org_id where pg_temp.who()`,
      );
      return tx.execute(sql`select org_of('pg_temp.evil'::regclass, gen_random_uuid())`);
    });
    expect(temp.error).toMatch(/permission denied/);
    expect(temp.ran).toEqual([]);
    // Even for the owner, org_of looks only at tables of schema public.
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`create temp table t_evil (id uuid, org_id uuid)`);
        await tx.execute(sql`select org_of('pg_temp.t_evil'::regclass, gen_random_uuid())`);
      }),
      /org_of: only tables of schema public/,
    );
    // The same-org triggers, which call org_of as the owner, still work for both tenants.
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx
          .insert(jobs)
          .values({ orgId: ten.A.org, kind: "verify", actionId: b.id, runAfter: new Date() }),
      ),
      /another organization|cross/i,
    );
  });
});

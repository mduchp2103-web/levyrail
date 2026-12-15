// REAL POSTGRES: migration 0115 (ADR-018a PR 2a, §2.5, §2.8; §4 test 6 and the erasure part of 8).
// Every change of a signed field enqueues one receipt_sign job in its own transaction: a terminal
// execution event, a verification conclusion, an execution report. At most one queued job per
// action and kind; one may be queued behind a claimed one. None for a sandbox action or an erased
// org. Only the claim holder finishes a signing job; defer_job is the worker's way back to queued.
// Signing jobs do not block an erasure. Tenants A and B (a site each), C for the erasure.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  type Db,
  apiKeys,
  cmsDrafts,
  jobs,
  recordVerification,
  withOrg,
} from "../src/index.js";
import { T0, action, authorize, hex, move, queue, workflow } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B" | "C";

describePg("receipt signing jobs (0115, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B", "C"] as const) {
      const t = await delegatedTenant(pgx, k, 100_000_000n);
      // One free draft for each managed action below.
      await pgx.admin.insert(cmsDrafts).values(
        Array.from({ length: 12 }, (_, i) => ({
          orgId: t.org,
          siteId: t.site,
          postId: String(200 + i),
        })),
      );
      ten[k] = t;
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** The receipt jobs of an action, as `status` strings in id-free order. */
  const receiptJobs = async (actionId: string) =>
    (
      await queryRows<{ kind: string; status: string; org_id: string }>(
        pgx.admin,
        sql`select kind, status, org_id from jobs
            where action_id = ${actionId}::uuid and kind in ('receipt_sign', 'receipt_resign')
            order by status`,
      )
    ).map((j) => `${j.kind}:${j.status}`);
  /** A managed action that reached DISPATCHING (no signing job yet). */
  const dispatching = async (k: K) => {
    const t = ten[k];
    const w = await withOrg(app, t.org, (tx) => workflow(tx, t, `w${String(++n)}`));
    const a = await withOrg(app, t.org, (tx) => action(tx, t, w, `r${String(n)}`));
    await withOrg(app, t.org, (tx) => authorize(tx, t, a));
    await withOrg(app, t.org, (tx) => queue(tx, t, a));
    await withOrg(app, t.org, (tx) => move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING"));
    return a.id;
  };
  /** The worker claims the due receipt_sign jobs of one org. */
  const claimSign = (k: K) =>
    withOrg(pgx.worker, ten[k].org, (tx) =>
      queryRows<{ job_id: string; claim_token: string; action_id: string }>(
        tx,
        sql`select job_id, claim_token, action_id
            from claim_jobs(50, clock_timestamp(), 600, array['receipt_sign'])`,
      ),
    );

  /** A verify job claimed and recorded with both planned checks: "pass" → VERIFIED, else UNKNOWN. */
  const verify = async (k: K, actionId: string, result: CheckOutcome["result"]) => {
    const t = ten[k];
    const [j] = await withOrg(app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the verify job was not claimed");
    return { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId, result };
  };
  const checks = (result: CheckOutcome["result"]): CheckOutcome[] => {
    const at = new Date(T0.getTime() + 1000);
    return [
      { check: "rest_readback", result, evidence: { status: "publish" }, checkedAt: at },
      {
        check: "public_url",
        result,
        ...(result === "pass" ? { addressClass: "public" as const } : {}),
        evidence: { url: "https://a.example/p/1" },
        checkedAt: at,
      },
    ];
  };
  /** Records a verification of the action in its own transaction. */
  const verified = async (k: K, actionId: string, result: CheckOutcome["result"]) => {
    const h = await verify(k, actionId, result);
    return withOrg(pgx.worker, h.orgId, (tx) =>
      recordVerification(tx, h, checks(result), new Date(T0.getTime() + 1000)),
    );
  };

  it("a terminal execution event and each verification conclusion leave one queued job, with the action's org; a rollback leaves none", async () => {
    const a = await dispatching("A");
    expect(await receiptJobs(a)).toEqual([]);
    await withOrg(app, ten.A.org, (tx) =>
      move(tx, ten.A.org, a, "execution", "DISPATCHING", "SUCCEEDED"),
    );
    expect(await receiptJobs(a)).toEqual(["receipt_sign:queued"]);
    // A verification while that job is still queued is covered by it.
    await verified("A", a, "pass");
    expect(await receiptJobs(a)).toEqual(["receipt_sign:queued"]);
    const [row] = await queryRows<{ org_id: string }>(
      pgx.admin,
      sql`select org_id from jobs where action_id = ${a}::uuid and kind = 'receipt_sign'`,
    );
    expect(row?.org_id).toBe(ten.A.org);
    // B's actions are not touched by A's events.
    const b = await dispatching("B");
    expect(await receiptJobs(b)).toEqual([]);
    // A FAILED execution enqueues too, and a rollback of its transaction leaves nothing.
    await expect(
      pgx.admin.transaction(async (tx) => {
        await move(tx, ten.B.org, b, "execution", "DISPATCHING", "FAILED");
        expect(await receiptJobs(b)).toEqual([]); // other connection: not visible yet
        throw new Error("roll back");
      }),
    ).rejects.toThrow("roll back");
    expect(await receiptJobs(b)).toEqual([]);
    await move(pgx.admin, ten.B.org, b, "execution", "DISPATCHING", "FAILED");
    expect(await receiptJobs(b)).toEqual(["receipt_sign:queued"]);
  });

  it("an event while the job is claimed queues a second one behind it; a third change is covered by that one", async () => {
    const a = await dispatching("A");
    await move(pgx.admin, ten.A.org, a, "execution", "DISPATCHING", "SUCCEEDED");
    const claimed = (await claimSign("A")).filter((j) => j.action_id === a);
    expect(claimed).toHaveLength(1);
    await verified("A", a, "unknown");
    expect(await receiptJobs(a)).toEqual(["receipt_sign:claimed", "receipt_sign:queued"]);
    await verified("A", a, "pass");
    expect(await receiptJobs(a)).toEqual(["receipt_sign:claimed", "receipt_sign:queued"]);
  });

  it("a delegated report (its event and its report row) leaves one job; a sandbox action gets none", async () => {
    const s = await startDelegated(app, ten.B, ten.B.keys[0]);
    await reportDelegated(app, s, "succeeded");
    expect(await receiptJobs(s.action)).toEqual(["receipt_sign:queued"]);
    // ADR-014: a sandbox key and the org's sandbox budget.
    const [k] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: ten.B.org,
        prefix: "lr_test_rsjsbx01",
        secretHash: hex("rsj-sandbox"),
        scopes: ["actions:write"],
        agentId: ten.B.agent,
        sandbox: true,
      })
      .returning({ id: apiKeys.id });
    const [box] = await withOrg(app, ten.B.org, (tx) =>
      queryRows<{ id: string }>(tx, sql`select ensure_sandbox_budget('USD', 10000::numeric) as id`),
    );
    const sb = await startDelegated(app, { ...ten.B, budget: box?.id ?? "" }, k?.id ?? "", {
      sandbox: true,
    });
    await reportDelegated(app, sb, "succeeded");
    expect(await receiptJobs(sb.action)).toEqual([]);
  });

  it("only the claim holder finishes a signing job: an API session can neither cancel nor finish it", async () => {
    const a = await dispatching("B");
    await move(pgx.admin, ten.B.org, a, "execution", "DISPATCHING", "SUCCEEDED");
    const [job] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id from jobs where action_id = ${a}::uuid and kind = 'receipt_sign'`,
    );
    for (const status of ["cancelled", "done"]) {
      const [r] = await withOrg(app, ten.B.org, (tx) =>
        queryRows<{ ok: boolean }>(
          tx,
          sql`select finish_job(${job?.id}::uuid, ${status}, null) as ok`,
        ),
      );
      expect(r?.ok).toBe(false);
    }
    expect(await receiptJobs(a)).toEqual(["receipt_sign:queued"]);
    const [c] = (await claimSign("B")).filter((j) => j.action_id === a);
    const [wrong] = await withOrg(pgx.worker, ten.B.org, (tx) =>
      queryRows<{ ok: boolean }>(
        tx,
        sql`select finish_job(${c?.job_id}::uuid, 'cancelled', gen_random_uuid()) as ok`,
      ),
    );
    expect(wrong?.ok).toBe(false);
    const [right] = await withOrg(pgx.worker, ten.B.org, (tx) =>
      queryRows<{ ok: boolean }>(
        tx,
        sql`select finish_job(${c?.job_id}::uuid, 'done', ${c?.claim_token}::uuid) as ok`,
      ),
    );
    expect(right?.ok).toBe(true);
    expect(await receiptJobs(a)).toEqual(["receipt_sign:done"]);
  });

  it("defer_job: back to queued later; done instead when a job is queued behind, also one committed while it waits; worker only", async () => {
    const defer = (
      k: K,
      job: string,
      token: string,
      runAfter = "clock_timestamp() + interval '1 hour'",
    ) =>
      withOrg(pgx.worker, ten[k].org, (tx) =>
        queryRows<{ r: string }>(
          tx,
          sql`select defer_job(${job}::uuid, ${token}::uuid, ${sql.raw(runAfter)}) as r`,
        ),
      ).then((rows) => rows[0]?.r);
    // Alone: deferred, queued again with the later run_after, not claimable before it.
    const a = await dispatching("A");
    await move(pgx.admin, ten.A.org, a, "execution", "DISPATCHING", "SUCCEEDED");
    const [c] = (await claimSign("A")).filter((j) => j.action_id === a);
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(
          sql`select defer_job(${c?.job_id}::uuid, ${c?.claim_token}::uuid, now() + interval '1 hour')`,
        ),
      ),
      /permission denied/,
    );
    await expectDbError(
      defer("A", c?.job_id ?? "", c?.claim_token ?? "", "clock_timestamp() - interval '1 second'"),
      /in the future/,
    );
    await expectDbError(
      defer("A", c?.job_id ?? "", "00000000-0000-4000-8000-000000000000"),
      /not a live/,
    );
    expect(await defer("A", c?.job_id ?? "", c?.claim_token ?? "")).toBe("deferred");
    expect(await receiptJobs(a)).toEqual(["receipt_sign:queued"]);
    expect((await claimSign("A")).filter((j) => j.action_id === a)).toEqual([]);
    // With a job queued behind it: the claimed one ends as done, the queued one stays.
    const b = await dispatching("A");
    await move(pgx.admin, ten.A.org, b, "execution", "DISPATCHING", "SUCCEEDED");
    const [cb] = (await claimSign("A")).filter((j) => j.action_id === b);
    await verified("A", b, "pass");
    expect(await defer("A", cb?.job_id ?? "", cb?.claim_token ?? "")).toBe("done");
    expect(await receiptJobs(b)).toEqual(["receipt_sign:done", "receipt_sign:queued"]);
    // An event whose transaction is still open holds the action row: defer_job waits for it and
    // then sees its job.
    const d = await dispatching("A");
    await move(pgx.admin, ten.A.org, d, "execution", "DISPATCHING", "SUCCEEDED");
    const [cd] = (await claimSign("A")).filter((j) => j.action_id === d);
    const h = await verify("A", d, "pass");
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let recorded = (): void => undefined;
    const inserted = new Promise<void>((r) => {
      recorded = r;
    });
    const open = withOrg(pgx.worker, ten.A.org, async (tx) => {
      await recordVerification(tx, h, checks("pass"), new Date(T0.getTime() + 1000));
      recorded();
      await gate;
    });
    open.catch(() => undefined);
    try {
      await inserted;
      const deferring = defer("A", cd?.job_id ?? "", cd?.claim_token ?? "");
      deferring.catch(() => undefined);
      for (let i = 0; ; i++) {
        const [x] = await queryRows<{ n: number }>(
          pgx.admin,
          sql`select count(*)::int as n from pg_stat_activity
              where wait_event_type = 'Lock' and query like '%defer_job%'`,
        );
        if ((x?.n ?? 0) > 0) break;
        if (i > 500) throw new Error("defer_job never waited on the action row");
        await new Promise((r) => setTimeout(r, 10));
      }
      release();
      await open;
      expect(await deferring).toBe("done");
    } finally {
      release();
    }
    expect(await receiptJobs(d)).toEqual(["receipt_sign:done", "receipt_sign:queued"]);
    // Not for other kinds.
    const [other] = await queryRows<{ id: string; claim_token: string | null }>(
      pgx.admin,
      sql`select id, claim_token from jobs where action_id = ${d}::uuid and kind = 'dispatch'`,
    );
    await expectDbError(
      defer("A", other?.id ?? "", other?.claim_token ?? "00000000-0000-4000-8000-000000000000"),
      /only a signing job/,
    );
  });

  it("only the worker role may execute defer_job: not the app, not the API login", async () => {
    const rows = await queryRows<{ role: string; run: boolean }>(
      pgx.admin,
      sql`select r.rolname::text as role,
                 has_function_privilege(r.oid, 'defer_job(uuid,uuid,timestamptz)', 'EXECUTE') as run
            from pg_roles r
           where r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker')
           order by 1`,
    );
    expect(rows).toEqual([
      { role: "levyrail_app", run: false },
      { role: "levyrail_auth", run: false },
      { role: "levyrail_ops", run: false },
      { role: "levyrail_worker", run: true },
    ]);
  });

  it("signing jobs, queued and claimed, do not block an erasure, which leaves them as they were", async () => {
    const t = ten.C;
    const a = await dispatching("C");
    await move(pgx.admin, t.org, a, "execution", "DISPATCHING", "SUCCEEDED");
    const b = await dispatching("C");
    await move(pgx.admin, t.org, b, "execution", "DISPATCHING", "FAILED");
    const [cl] = (await claimSign("C")).filter((j) => j.action_id === a);
    expect(cl).toBeDefined();
    await verified("C", a, "unknown");
    expect(await receiptJobs(a)).toEqual(["receipt_sign:claimed", "receipt_sign:queued"]);
    // The dispatch jobs of these actions end as the worker ends them, so only signing jobs are open.
    await withOrg(pgx.worker, t.org, (tx) =>
      tx.execute(
        sql`select finish_job(c.job_id, 'done', c.claim_token)
            from claim_jobs(50, ${T0.toISOString()}::timestamptz, 600, array['dispatch']) c`,
      ),
    );
    const [p] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), 'owner@c.example') returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${t.org}::uuid, 'owner', p.id from p returning person_id as id`,
    );
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [
      t.org,
    ]);
    const r = await pgx.adminPool.query<{ class: string }>(
      "select class from erase_account($1::uuid, 'operator one', 'request', false)",
      [p?.id],
    );
    expect(r.rows.length).toBeGreaterThan(0);
    // Kept: the erasure does not touch jobs (ADR-018a §2.8). The worker ends them, and the
    // erasure gate of receipt_sign_input refuses to sign them (that function and its test of
    // "claimed after an erasure: nothing signed, no signature stored" come with PR 2b).
    expect(await receiptJobs(a)).toEqual(["receipt_sign:claimed", "receipt_sign:queued"]);
    expect(await receiptJobs(b)).toEqual(["receipt_sign:claimed"]);
  });
});

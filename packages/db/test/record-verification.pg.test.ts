// REAL POSTGRES: record_verification (migration 0106, ADR-015 §2.1) under role levyrail_worker,
// the one role that may run it since 0107 (`app` below is the worker's connection).
// Two tenants, each with its own actions and verify jobs. The function is the one writer of a
// verification: rows, the event that cites them and the end of the job, or nothing at all.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  type Db,
  actionEvents,
  actions,
  jobs,
  recordVerification,
  verificationResults,
  withOrg,
} from "../src/index.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  move,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
interface Held {
  jobId: string;
  claimToken: string;
  orgId: string;
  actionId: string;
}
const T1 = new Date(T0.getTime() + 1000);
const rest = (result: CheckOutcome["result"] = "pass"): CheckOutcome => ({
  check: "rest_readback",
  result,
  evidence: { status: "publish" },
  checkedAt: T1,
});
const page = (result: CheckOutcome["result"] = "pass"): CheckOutcome => ({
  check: "public_url",
  result,
  ...(result === "pass" ? { addressClass: "public" as const } : {}),
  evidence: { url: "https://alpha.example/p/1" },
  checkedAt: T1,
});

describePg("record_verification (0106, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.worker;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 30, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** An action of tenant `k` brought to `execution`, as the dispatch does. */
  const actionAt = async (k: K, execution: "SUCCEEDED" | "DISPATCHING" = "SUCCEEDED") => {
    const t = ten[k];
    return withOrg(app, t.org, async (tx) => {
      const name = `rv${String(++n)}`;
      const a = await action(tx, t, await workflow(tx, t, name), name);
      await authorize(tx, t, a);
      await queue(tx, t, a);
      await move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING");
      if (execution === "SUCCEEDED")
        await move(tx, t.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
      return a.id;
    });
  };
  /** A job of `kind` for the action, claimed at T0 for 60 seconds. */
  const claimed = async (k: K, actionId: string, kind = "verify"): Promise<Held> => {
    const t = ten[k];
    const [j] = await withOrg(app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind, actionId, runAfter: T0 }).returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      app,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array[${kind}])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the job was not claimed");
    return { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId };
  };
  const ready = async (k: K) => claimed(k, await actionAt(k));
  const record = (k: K, job: Held, checks: readonly CheckOutcome[], now = T1) =>
    withOrg(app, ten[k].org, (tx) => recordVerification(tx, job, checks, now));
  /** What the database holds about the verification of one action (read by the owner). */
  const stored = async (actionId: string) => {
    const rows = await pgx.admin
      .select()
      .from(verificationResults)
      .where(eq(verificationResults.actionId, actionId));
    const events = await pgx.admin
      .select()
      .from(actionEvents)
      .where(and(eq(actionEvents.actionId, actionId), eq(actionEvents.axis, "verification")));
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, actionId));
    const js = await pgx.admin.select().from(jobs).where(eq(jobs.actionId, actionId));
    return {
      rows,
      events,
      status: a?.verificationStatus,
      verifyJobs: js.filter((j) => j.kind === "verify").map((j) => j.status),
    };
  };
  const nothing = async (actionId: string) => {
    expect(await stored(actionId)).toEqual({
      rows: [],
      events: [],
      status: "NOT_CHECKED",
      verifyJobs: ["claimed"],
    });
  };

  it("stores the rows, the event that cites exactly them and the end of the job, for each tenant", async () => {
    const cases: [readonly CheckOutcome[], string][] = [
      [[rest(), page()], "VERIFIED"],
      [[rest(), page("fail")], "FAILED"],
      [[rest(), page("unknown")], "UNKNOWN"],
      // Checks that do not cover the plan never verify.
      [[rest()], "UNKNOWN"],
      // A row of a planned check that is not a pass, next to a pass of the same check.
      [[rest(), rest("unknown"), page()], "UNKNOWN"],
    ];
    for (const k of ["A", "B"] as const)
      for (const [checks, to] of cases) {
        const job = await ready(k);
        expect(await record(k, job, checks)).toBe(to);
        const s = await stored(job.actionId);
        expect(s.status).toBe(to);
        expect(s.verifyJobs).toEqual(["done"]);
        expect(s.rows.map((r) => [r.orgId, r.jobId, r.check, r.result])).toEqual(
          checks.map((c) => [ten[k].org, job.jobId, c.check, c.result]),
        );
        expect(s.rows.map((r) => r.checkedAt.toISOString())).toEqual(
          checks.map(() => T1.toISOString()),
        );
        expect(s.events).toHaveLength(1);
        const [e] = s.events;
        expect([e?.orgId, e?.fromStatus, e?.toStatus, e?.actorKind, e?.actorId, e?.source]).toEqual(
          [ten[k].org, "NOT_CHECKED", to, "system", null, "verifier"],
        );
        expect(e?.occurredAt.toISOString()).toBe(T1.toISOString());
        expect([...(e?.data as { results: string[] }).results].sort()).toEqual(
          s.rows.map((r) => r.id).sort(),
        );
      }
  });

  it("the org and the action are the job's: what the caller says about them is not read", async () => {
    const job = await ready("A");
    const other = await actionAt("A");
    const foreign = await actionAt("B");
    // The same job handed over with another action of the org, then with B's org and action.
    expect(await record("A", { ...job, actionId: other }, [rest(), page()])).toBe("VERIFIED");
    expect((await stored(job.actionId)).status).toBe("VERIFIED");
    for (const id of [other, foreign])
      expect(await stored(id)).toEqual({
        rows: [],
        events: [],
        status: "NOT_CHECKED",
        verifyJobs: [],
      });
    const second = await ready("A");
    expect(
      await record("A", { ...second, orgId: ten.B.org, actionId: foreign }, [rest(), page()]),
    ).toBe("VERIFIED");
    expect((await stored(second.actionId)).status).toBe("VERIFIED");
    expect((await stored(foreign)).rows).toEqual([]);
  });

  it("a claim that is not this worker's live verify claim of its own org writes nothing", async () => {
    const job = await ready("A");
    const ok = [rest(), page()];
    // Another token; the lease ran out; another tenant's session; no tenant at all.
    expect(await record("A", { ...job, claimToken: job.jobId }, ok)).toBe("claim_lost");
    expect(await record("A", job, ok, new Date(T0.getTime() + 61_000))).toBe("claim_lost");
    expect(await record("B", job, ok)).toBe("claim_lost");
    expect(await recordVerification(app, job, ok, T1)).toBe("claim_lost");
    await nothing(job.actionId);
    // A job of another kind, claimed with a live token.
    const otherKind = await claimed("A", job.actionId, "reconcile");
    expect(await record("A", otherKind, ok)).toBe("claim_lost");
    // An unknown job, and missing arguments.
    expect(await record("A", { ...job, jobId: job.claimToken }, ok)).toBe("claim_lost");
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(
          sql`select record_verification(${job.jobId}::uuid, null, '[]'::jsonb, ${T1.toISOString()}::timestamptz)`,
        ),
      ),
      /record_verification: invalid argument/,
    );
    await nothing(job.actionId);
    // The live claim still works afterwards, once: the second call has no claim left.
    expect(await record("A", job, ok)).toBe("VERIFIED");
    expect(await record("A", job, ok)).toBe("claim_lost");
    const s = await stored(job.actionId);
    expect([s.rows.length, s.events.length, s.verifyJobs]).toEqual([2, 1, ["done"]]);
  });

  it("an execution that has not succeeded cannot be verified, and the job stays claimed", async () => {
    for (const k of ["A", "B"] as const) {
      const id = await actionAt(k, "DISPATCHING");
      const job = await claimed(k, id);
      await expectDbError(
        record(k, job, [rest(), page()]),
        /verification needs execution SUCCEEDED/,
      );
      await nothing(id);
    }
  });

  it("no checks, or something that is not a list of checks, is refused before anything is written", async () => {
    const job = await ready("A");
    await expectDbError(record("A", job, []), /needs at least one check/);
    const raw = (checks: string) =>
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(
          sql`select record_verification(${job.jobId}::uuid, ${job.claimToken}::uuid, ${checks}::jsonb,
                ${T1.toISOString()}::timestamptz)`,
        ),
      );
    await expectDbError(raw("{}"), /needs at least one check/);
    await expectDbError(raw("null"), /needs at least one check/);
    await expectDbError(raw('["rest_readback"]'), /a check is an object with its evidence/);
    await expectDbError(
      raw('[{"check": "rest_readback", "result": "pass", "checked_at": "2027-03-04T10:00:01Z"}]'),
      /a check is an object with its evidence/,
    );
    // The table's own rules still judge each row: an unknown result, a pass without its class.
    await expectDbError(
      raw(
        '[{"check": "rest_readback", "result": "maybe", "evidence": {}, "checked_at": "2027-03-04T10:00:01Z"}]',
      ),
      /verification_results_result_known/,
    );
    await expectDbError(
      raw(
        '[{"check": "public_url", "result": "pass", "evidence": {}, "checked_at": "2027-03-04T10:00:01Z"}]',
      ),
      /verification_results_public_pass_has_address/,
    );
    await nothing(job.actionId);
  });

  it("a provider object verifies one action per org: the second one is stored as a mismatch", async () => {
    const ev = { provider: "stripe", verdict: "pass", object_id: "re_1" };
    const read: CheckOutcome = {
      check: "connector_read",
      result: "pass",
      evidence: ev,
      checkedAt: T1,
    };
    const first = await ready("A");
    expect(await record("A", first, [rest(), page(), read])).toBe("VERIFIED");
    const again = await ready("A");
    expect(await record("A", again, [rest(), page(), read])).toBe("FAILED");
    const s = await stored(again.actionId);
    expect(s.rows.map((r) => [r.check, r.result])).toEqual([
      ["rest_readback", "pass"],
      ["public_url", "pass"],
      ["connector_read", "fail"],
    ]);
    expect(s.rows[2]?.evidence).toEqual({ ...ev, verdict: "mismatch", failed: "object_reused" });
    // The action that holds the object reads it again in a later run: still a pass.
    const rerun = await claimed("A", first.actionId);
    expect(await record("A", rerun, [rest(), page(), read])).toBe("VERIFIED");
    expect(
      (await stored(first.actionId)).rows.filter((r) => r.check === "connector_read"),
    ).toMatchObject([{ result: "pass" }, { result: "pass", jobId: rerun.jobId }]);
    // The same object id in another org is that org's own.
    const b = await ready("B");
    expect(await record("B", b, [rest(), page(), read])).toBe("VERIFIED");
    expect(
      await queryRows(
        pgx.admin,
        sql`select org_id, action_id from connector_evidence_keys where object_id = 're_1' order by recorded_at`,
      ),
    ).toEqual([
      { org_id: ten.A.org, action_id: first.actionId },
      { org_id: ten.B.org, action_id: b.actionId },
    ]);
  });

  it("is executable by levyrail_worker only (ADR-015 §4 step 2)", async () => {
    expect(
      await queryRows(
        pgx.admin,
        sql`select p.prosecdef as definer, p.proconfig::text as config,
                   array(select coalesce(r.rolname, 'PUBLIC') from aclexplode(p.proacl) a
                         left join pg_roles r on r.oid = a.grantee
                         where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner order by 1)::text[] as grantees
            from pg_proc p where p.proname = 'record_verification'`,
      ),
    ).toEqual([
      {
        definer: true,
        config: '{"search_path=pg_catalog, public, pg_temp"}',
        grantees: ["levyrail_worker"],
      },
    ]);
  });
});

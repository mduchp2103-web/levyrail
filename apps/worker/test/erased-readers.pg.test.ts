// REAL POSTGRES: LEV-010 slice L4a (ADR-010 §2.4 point 1): every path that reads snapshot content
// to act stops at the marker of an erased org. `erase_account()` refuses while a job is open, so
// these are the second, independent guard: here the marker is inserted by the owner while a job
// is still queued. One erased tenant per path, and tenant B, which goes on. No call to the CMS,
// no new verification result, nothing guessed about an unknown outcome.
import {
  type ClaimedJob,
  type Db,
  claimJobs,
  decideApproval,
  openWorkflow,
  proposeAction,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type WorkerDeps,
  envCredentialResolver,
  runDispatch,
  runReconcile,
  siteCms,
} from "../src/index.js";
import { runVerify } from "../src/verify/index.js";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { MemoryCms } from "./cms.js";

class CountingCms extends MemoryCms {
  reads = 0;
  override readPost(...a: Parameters<MemoryCms["readPost"]>) {
    this.reads++;
    return super.readPost(...a);
  }
}

describePg("an erased org and the worker's readers (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"D" | "R" | "V" | "B", Tenant>;
  const memory = new CountingCms();
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["D", "R", "V", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 20, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
  const deps = (now: Date = at(60)): WorkerDeps => {
    const cms = siteCms(envCredentialResolver({ LEVYRAIL_CRED_WP_DEMO: "tech:pw" }), () => memory);
    return { db: app, reader: cms, writer: cms, now: () => now };
  };
  async function approved(t: Tenant) {
    const key = `er${String(n++)}`;
    return withOrg(app, t.org, async (tx) => {
      const w = await openWorkflow(
        tx,
        { orgId: t.org, agentId: t.agent },
        { idempotencyKey: key, siteId: t.site },
        T0,
      );
      const p = await proposeAction(
        tx,
        memory,
        { orgId: t.org, agentId: t.agent },
        {
          idempotencyKey: key,
          workflowId: w.workflowId,
          title: `T ${key}`,
          content: `B ${key}`,
          expiresAt: new Date(T0.getTime() + 3_600_000),
        },
        T0,
      );
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        p.actionId,
        { decision: "approve", snapshotHash: p.snapshotHash },
        T0,
      );
      return p.actionId;
    });
  }
  /** The marker of an erased org, as `erase_account()` leaves it. */
  const erase = async (org: string) => {
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select erasure_lock($1::uuid)", [org]);
      await c.query(
        `with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-' || $1 || '@example.test') returning id),
              r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                    select gen_random_uuid(), p.id, array[$1]::uuid[], $2, 'op', 'asked', '{}'::jsonb from p returning id)
         insert into org_content_erasures (org_id, erased_at, erasure_request_id)
         select $1::uuid, now(), r.id from r`,
        [org, "ef".repeat(32)],
      );
      await c.query("commit");
    } finally {
      c.release();
    }
  };
  const state = async (id: string) =>
    (
      await queryRows<{ a: string; e: string; v: string; open: number; results: number }>(
        pgx.admin,
        sql`select authorization_status as a, execution_status as e, verification_status as v,
                   (select count(*)::int from jobs j where j.action_id = x.id and j.status in ('queued', 'claimed')
                      and j.kind not in ('receipt_sign', 'receipt_resign')) as open,
                   (select count(*)::int from verification_results r where r.action_id = x.id) as results
            from actions x where x.id = ${id}::uuid`,
      )
    )[0];
  const claim = async (kind: ClaimedJob["kind"], now: Date, ids: string[]) => {
    const jobs = await claimJobs(app, now, 60, 50, [kind]);
    return ids.map((id) => {
      const j = jobs.find((x) => x.actionId === id);
      if (j === undefined) throw new Error(`no ${kind} job for ${id}`);
      return j;
    });
  };

  it("dispatch: the erased org's action is INVALIDATED with reason content_erased, nothing is read or written; B is published", async () => {
    const [a, b] = [await approved(ten.D), await approved(ten.B)];
    const [ja, jb] = await claim("dispatch", at(60), [a, b]);
    await erase(ten.D.org);
    const before = { reads: memory.reads, writes: memory.writes };
    expect(await runDispatch(deps(), ja as ClaimedJob)).toBe("stopped");
    expect({ reads: memory.reads, writes: memory.writes }).toEqual(before);
    expect(await state(a)).toMatchObject({ a: "INVALIDATED", e: "NOT_STARTED", open: 0 });
    const reason = await queryRows<{ reason: string; source: string }>(
      pgx.admin,
      sql`select reason, source from action_events where action_id = ${a}::uuid and to_status = 'INVALIDATED'`,
    );
    // A fixed word of the system, not content: it is stored as it is (ADR-010 §2.5).
    expect(reason).toEqual([{ reason: "content_erased", source: "dispatch_check" }]);
    expect(await runDispatch(deps(), jb as ClaimedJob)).toBe("published");
    expect(await state(b)).toMatchObject({ a: "AUTHORIZED", e: "SUCCEEDED" });
  });

  it("reconcile: an unknown outcome of an erased org stays UNKNOWN for a person; no read, no further job", async () => {
    const [a, b] = [await approved(ten.R), await approved(ten.B)];
    const [ja, jb] = await claim("dispatch", at(60), [a, b]);
    memory.mode = "timeout_after_write";
    expect(await runDispatch(deps(), ja as ClaimedJob)).toBe("unknown");
    expect(await runDispatch(deps(), jb as ClaimedJob)).toBe("unknown");
    memory.mode = "normal";
    await erase(ten.R.org);
    const later = at(60 + 3600);
    const [ra, rb] = await claim("reconcile", later, [a, b]);
    const reads = memory.reads;
    expect(await runReconcile(deps(later), ra as ClaimedJob)).toBe("manual_check");
    expect(memory.reads).toBe(reads);
    expect(await state(a)).toMatchObject({ e: "UNKNOWN", open: 0 });
    expect(await runReconcile(deps(later), rb as ClaimedJob)).toBe("succeeded");
    expect(memory.reads).toBeGreaterThan(reads);
    expect(await state(b)).toMatchObject({ e: "SUCCEEDED" });
  });

  it("verify: no read and no verification result for an erased org; the job ends", async () => {
    const a = await approved(ten.V);
    const [ja] = await claim("dispatch", at(60), [a]);
    expect(await runDispatch(deps(), ja as ClaimedJob)).toBe("published");
    await erase(ten.V.org);
    const later = at(120);
    const [va] = await claim("verify", later, [a]);
    const reads = memory.reads;
    expect(await runVerify({ ...deps(later), publicCheck: {} as never }, va as ClaimedJob)).toBe(
      "skipped",
    );
    expect(memory.reads).toBe(reads);
    expect(await state(a)).toMatchObject({ e: "SUCCEEDED", v: "NOT_CHECKED", open: 0, results: 0 });
  });
});

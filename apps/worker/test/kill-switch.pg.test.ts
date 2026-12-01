// REAL POSTGRES: a kill switch stops the worker's dispatch (LEV-012 S3c, spec §5.1 and §5.2 case
// 8). Two tenants, one site each, the real loop and an in-memory CMS: the switch of A stops A's
// writes and B's go on; "off" lets A's action through once. A switch that comes on after the claim
// (the race window) ends the dispatch as "paused": no attempt row, no write, nothing recorded.
import {
  type Db,
  claimJobs,
  decideApproval,
  openWorkflow,
  proposeAction,
  publishAttempts,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  type WorkerDeps,
  envCredentialResolver,
  runDispatch,
  runLoop,
  siteCms,
} from "../src/index.js";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { MemoryCms } from "./cms.js";

describePg("kill switch and the worker (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let memory: MemoryCms;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 20, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });
  beforeEach(() => {
    memory = new MemoryCms();
  });

  const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
  const deps = (now: Date = at(60)): WorkerDeps => {
    const cms = siteCms(envCredentialResolver({ LEVYRAIL_CRED_WP_DEMO: "tech:pw" }), () => memory);
    return { db: app, reader: cms, writer: cms, now: () => now };
  };
  const settings = { leaseSeconds: 60, pollMs: 5, batch: 10 };

  async function approved(t: Tenant) {
    const key = `ks${String(n++)}`;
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
  const execution = async (id: string) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select execution_status as s from actions where id = ${id}`,
      )
    )[0]?.s;
  const attempts = async (id: string) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from publish_attempts where action_id = ${id}::uuid`,
      )
    )[0]?.n;
  /** The setter as the route will call it: the org of the session, its own transaction. */
  const setOrg = (t: Tenant, state: "on" | "off") =>
    withOrg(app, t.org, (tx) =>
      tx.execute(
        sql`select id from set_kill_switch('org', null, ${state}, ${t.user}::uuid, 'test')`,
      ),
    );
  /** Stops the loop once `done()` holds. */
  const until = (done: () => Promise<boolean>) => {
    const stop = new AbortController();
    const wait = async (_ms: number, signal: AbortSignal) => {
      if (await done()) stop.abort();
      if (!signal.aborted) await new Promise((r) => setTimeout(r, 1));
    };
    return { stop, wait };
  };

  it("8. switch on for A: A's action is not published while B's is; off: A's is published once", async () => {
    await setOrg(ten.A, "on");
    const [a, b] = [await approved(ten.A), await approved(ten.B)];
    const first = until(async () => (await execution(b)) === "SUCCEEDED");
    await runLoop(deps(), settings, first.stop.signal, first.wait);
    // B went through; A's job was never handed out (a few more polls to be sure).
    const idle = new AbortController();
    setTimeout(() => {
      idle.abort();
    }, 150);
    const polled = await runLoop(deps(), settings, idle.signal);
    expect(polled.jobs).toBe(0);
    expect(memory.writes).toBe(1);
    expect(await execution(a)).toBe("QUEUED");
    expect(await attempts(a)).toBe(0);
    expect(await execution(b)).toBe("SUCCEEDED");
    await setOrg(ten.A, "off");
    const second = until(async () => (await execution(a)) === "SUCCEEDED");
    await runLoop(deps(), settings, second.stop.signal, second.wait);
    expect(memory.writes).toBe(2);
    expect(await attempts(a)).toBe(1);
  });

  it("a switch that comes on after the claim: A's dispatch is paused, B's goes on; nothing of A is written", async () => {
    const [id, other] = [await approved(ten.A), await approved(ten.B)];
    const claimedJobs = await claimJobs(app, at(60), 60, 10, ["dispatch"]);
    const job = claimedJobs.find((j) => j.actionId === id);
    const jobB = claimedJobs.find((j) => j.actionId === other);
    if (job === undefined || jobB === undefined) throw new Error("no dispatch job for the actions");
    await setOrg(ten.A, "on"); // the race: both claimed, then A's switch
    expect(await runDispatch(deps(), job)).toBe("paused");
    expect(memory.writes).toBe(0);
    expect(await attempts(id)).toBe(0);
    expect(await execution(id)).toBe("QUEUED");
    // Rolled back whole: no DISPATCHING event is left either (hard rule 3).
    const dispatching = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from action_events where action_id = ${id}::uuid and to_status = 'DISPATCHING'`,
    );
    expect(dispatching[0]?.n).toBe(0);
    const rows = await withOrg(app, ten.A.org, (tx) => tx.select().from(publishAttempts));
    expect(rows.filter((r) => r.actionId === id)).toEqual([]);
    // B is not covered: its dispatch, claimed with A's, is written once.
    expect(await runDispatch(deps(), jobB)).toBe("published");
    expect(memory.writes).toBe(1);
    expect(await execution(other)).toBe("SUCCEEDED");
    // The claim lapses; while the switch is on A's job is not handed out again, it is queued ...
    const lapsed = at(60 + 120);
    expect(
      (await claimJobs(app, lapsed, 60, 10, ["dispatch"])).filter((j) => j.actionId === id),
    ).toEqual([]);
    expect(await execution(id)).toBe("QUEUED");
    const status = await queryRows<{ status: string }>(
      pgx.admin,
      sql`select status from jobs where action_id = ${id}::uuid and kind = 'dispatch'`,
    );
    expect(status).toEqual([{ status: "queued" }]);
    // ... and after "off" a worker dispatches it once.
    await setOrg(ten.A, "off");
    const done = until(async () => (await execution(id)) === "SUCCEEDED");
    await runLoop(deps(lapsed), settings, done.stop.signal, done.wait);
    expect(memory.writes).toBe(2);
    expect(await attempts(id)).toBe(1);
    expect(await attempts(other)).toBe(1);
  });
});

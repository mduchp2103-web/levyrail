// REAL POSTGRES: the worker loop (LEV-003b). Role levyrail_app, two tenants with one site each
// (two sites), credentials resolved per site, an in-memory CMS behind the port.
import type { CmsSiteRef } from "@levyrail/contracts";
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
import { type WorkerDeps, envCredentialResolver, runLoop, siteCms } from "../src/index.js";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { MemoryCms } from "./cms.js";

describePg("worker loop (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let memory: MemoryCms;
  let factoryCalls: string[];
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
    factoryCalls = [];
  });

  /** Both tenants' sites use credential_ref "WP_DEMO" (fixture); one env var serves both. */
  const deps = (
    over: Partial<WorkerDeps> = {},
    env: Record<string, string> = { LEVYRAIL_CRED_WP_DEMO: "tech:pw" },
  ) => {
    const cms = siteCms(envCredentialResolver(env), (site: CmsSiteRef) => {
      factoryCalls.push(site.id);
      return memory;
    });
    return {
      db: app,
      reader: cms,
      writer: cms,
      now: () => new Date(T0.getTime() + 60_000),
      ...over,
    };
  };
  const settings = { leaseSeconds: 60, pollMs: 5, batch: 10 };

  async function approved(t: Tenant) {
    const key = `k${String(n++)}`;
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

  /** Stops the loop once `done()` holds (the test's own signal). */
  const until = (done: () => Promise<boolean>) => {
    const stop = new AbortController();
    const wait = async (_ms: number, signal: AbortSignal) => {
      if (await done()) stop.abort();
      if (!signal.aborted) await new Promise((r) => setTimeout(r, 1));
    };
    return { stop, wait };
  };

  it("one full cycle on two tenants: claim → dispatch → SUCCEEDED, one write each", async () => {
    const ids = [await approved(ten.A), await approved(ten.B)];
    const { stop, wait } = until(async () =>
      (await Promise.all(ids.map(execution))).every((s) => s === "SUCCEEDED"),
    );
    await runLoop(deps(), settings, stop.signal, wait);
    expect(await Promise.all(ids.map(execution))).toEqual(["SUCCEEDED", "SUCCEEDED"]);
    expect(memory.writes).toBe(2);
    expect(new Set(factoryCalls)).toEqual(new Set([ten.A.site, ten.B.site]));
  });

  it("SIGTERM while writing: the running attempt finishes, the next claimed job is not started, no second write", async () => {
    const first = await approved(ten.A);
    const second = await approved(ten.B);
    const stop = new AbortController();
    await runLoop(
      deps({
        beforeWrite: () => {
          stop.abort();
          return Promise.resolve();
        },
      }), // the signal arrives mid-job
      settings,
      stop.signal,
    );
    const states = [await execution(first), await execution(second)].sort();
    expect(states).toEqual(["QUEUED", "SUCCEEDED"]); // one finished with its T2, one untouched
    expect(memory.writes).toBe(1);
    const attempts = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from publish_attempts where action_id in (${first}, ${second})`,
    );
    expect(attempts[0]?.n).toBe(1);
    // The untouched job's lease expires; the next worker dispatches it once.
    const later = new Date(T0.getTime() + 10 * 60_000);
    const { stop: s2, wait } = until(
      async () =>
        (await execution(first)) === "SUCCEEDED" && (await execution(second)) === "SUCCEEDED",
    );
    await runLoop(deps({ now: () => later }), settings, s2.signal, wait);
    expect(memory.writes).toBe(2);
  });

  it("two workers in parallel: every job written exactly once", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await approved(i % 2 === 0 ? ten.A : ten.B));
    const done = async () =>
      (await Promise.all(ids.map(execution))).every((s) => s === "SUCCEEDED");
    const one = until(done);
    const two = until(done);
    await Promise.all([
      runLoop(deps(), { ...settings, batch: 1 }, one.stop.signal, one.wait),
      runLoop(deps(), { ...settings, batch: 1 }, two.stop.signal, two.wait),
    ]);
    expect(memory.writes).toBe(6);
    const perAction = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from publish_attempts where action_id = any(${`{${ids.join(",")}}`}::uuid[]) group by action_id`,
    );
    expect(perAction.map((r) => r.n)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it("a missing credential stops the dispatch before its attempt", async () => {
    const id = await approved(ten.A);
    const [job] = await claimJobs(app, new Date(T0.getTime() + 60_000), 60, 10, ["dispatch"]);
    expect(job?.actionId).toBe(id);
    const { runDispatch } = await import("../src/index.js");
    if (job === undefined) throw new Error("no job");
    expect(await runDispatch(deps({}, {}), job)).toBe("read_failed");
    expect(await execution(id)).toBe("QUEUED");
    const rows = await withOrg(app, ten.A.org, (tx) => tx.select().from(publishAttempts));
    expect(rows.filter((r) => r.actionId === id)).toEqual([]);
  });
});

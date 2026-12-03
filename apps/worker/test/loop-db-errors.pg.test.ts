// REAL POSTGRES: issue #237 through the real loop. The worker's database connection is ended by
// the server while the outcome of a CMS write is being recorded (T2). The loop must stay up, run
// the other tenant's job, and never send the write a second time: when the lease ends, claim_jobs
// hands the same process a reconcile job (hard rule 5, ADR-001a §3). Role levyrail_app, two
// tenants with one site each (two sites), the production pool (`createWorkerPool`).
import type { CmsPublishRequest, CmsSiteRef } from "@levyrail/contracts";
import * as schema from "@levyrail/db";
import { type Db, decideApproval, openWorkflow, proposeAction, withOrg } from "@levyrail/db";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { type WorkerDeps, envCredentialResolver, runLoop, siteCms } from "../src/index.js";
import { createWorkerPool } from "../src/main.js";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { MemoryCms } from "./cms.js";

describePg("worker loop: the connection ends while an outcome is recorded (real Postgres)", () => {
  let pgx: FreshPostgres;
  /** The worker's own pool, built as in production, on the test database as levyrail_app. */
  let workerPool: pg.Pool;
  let worker: Db;
  /** A separate superuser session: holds the lock and ends the worker's backend. */
  let saboteur: pg.Client;
  const ten = {} as Record<"A" | "B", Tenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 20, org));
    }
    const url = pgx.adminPool.options.connectionString ?? "";
    workerPool = createWorkerPool(url);
    workerPool.on("connect", (client) => {
      void client.query("set role levyrail_app");
    });
    worker = drizzle(workerPool, { schema });
    saboteur = new pg.Client({ connectionString: url });
    await saboteur.connect();
  });
  afterAll(async () => {
    await saboteur.end();
    await workerPool.end();
    await pgx.close();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function approved(t: Tenant, memory: MemoryCms) {
    const key = `dbk${String(n++)}`;
    return withOrg(pgx.app, t.org, async (tx) => {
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
        sql`select count(*)::int as n from publish_attempts where action_id = ${id}`,
      )
    )[0]?.n;

  it("T2 of tenant A loses its connection after the write: the loop goes on, B succeeds, and A is reconciled by the same loop with one write only", async () => {
    const memory = new MemoryCms();
    const a = await approved(ten.A, memory);
    const b = await approved(ten.B, memory);
    const printed: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(" "));
    });
    const jobLines = () => printed.filter((p) => p.startsWith("worker job failed"));

    /** Mutating requests per site, counted in front of the fake. */
    const writes: Record<string, number> = { [ten.A.site]: 0, [ten.B.site]: 0 };
    /** How many backends the saboteur ended; -1 until it is done. */
    let killed = -1;
    let sabotage: Promise<void> | undefined;
    /**
     * Holds A's action row locked so that T2 (which updates it) has to wait, ends the backend
     * that waits for that lock, and lets go. The CMS write has been applied by then.
     */
    const cutT2 = async () => {
      await saboteur.query("begin");
      await saboteur.query("select 1 from actions where id = $1 for update", [a]);
      sabotage = (async () => {
        try {
          for (let i = 0; i < 500; i++) {
            const r = await saboteur.query<{ pid: number }>(
              `select pid from pg_stat_activity
                where datname = current_database() and pid <> pg_backend_pid()
                  and wait_event_type = 'Lock'`,
            );
            if (r.rows.length > 0) {
              for (const row of r.rows)
                await saboteur.query("select pg_terminate_backend($1)", [row.pid]);
              killed = r.rows.length;
              return;
            }
            await new Promise((res) => setTimeout(res, 10));
          }
          killed = 0;
        } finally {
          await saboteur.query("rollback");
        }
      })();
    };
    const cms = siteCms(
      envCredentialResolver({ LEVYRAIL_CRED_WP_DEMO: "tech:pw" }),
      (site: CmsSiteRef) => ({
        readPost: (s: CmsSiteRef, postId: string) => memory.readPost(s, postId),
        publishPost: async (s: CmsSiteRef, r: CmsPublishRequest) => {
          writes[site.id] = (writes[site.id] ?? 0) + 1;
          const result = await memory.publishPost(s, r);
          if (site.id === ten.A.site && sabotage === undefined) await cutT2();
          return result;
        },
      }),
    );

    let now = new Date(T0.getTime() + 60_000);
    const deps: WorkerDeps = { db: worker, reader: cms, writer: cms, now: () => now };
    const settings = { leaseSeconds: 60, pollMs: 5, batch: 10 };

    // The loop's own wait (called after every empty or failed claim) drives the three stages.
    const stop = new AbortController();
    const deadline = Date.now() + 20_000;
    let idleAfterFailure = 0;
    let midway: { a: string | undefined; b: string | undefined; writes: number[] } | undefined;
    const wait = async (_ms: number, signal: AbortSignal) => {
      if (Date.now() > deadline) stop.abort();
      else if (midway === undefined) {
        // Stage 1: A's job failed, B's is done. Then three more empty claims at the same clock:
        // the loop keeps claiming, and A's dispatch is not handed out while its lease runs.
        if (jobLines().length > 0 && (await execution(b)) === "SUCCEEDED") {
          idleAfterFailure++;
          if (idleAfterFailure >= 3) {
            midway = {
              a: await execution(a),
              b: await execution(b),
              writes: [writes[ten.A.site] ?? 0, writes[ten.B.site] ?? 0],
            };
            // Stage 2: A's lease has ended.
            now = new Date(T0.getTime() + 10 * 60_000);
          }
        }
      } else if ((await execution(a)) === "SUCCEEDED") stop.abort();
      if (!signal.aborted) await new Promise((r) => setTimeout(r, 1));
    };

    // The loop does not reject. Counted: B's dispatch and A's reconcile, not A's failed dispatch.
    await expect(runLoop(deps, settings, stop.signal, wait)).resolves.toEqual({ jobs: 2 });
    await sabotage;

    // The failure was the real one: one backend, waiting inside T2, ended by the server.
    expect(killed).toBe(1);
    // Said once, by class (and SQLSTATE) only; nothing printed carries a message or a URL.
    expect(jobLines()).toHaveLength(1);
    expect(jobLines()[0]?.split("\n")[0]).toMatch(
      /^worker job failed \(dispatch\): \w+( [0-9A-Z]{5})?$/,
    );
    for (const p of printed) {
      expect(p.split("\n")[0]).toMatch(
        /^(worker job failed \((dispatch|reconcile|verify)\): \w+( [0-9A-Z]{5})?|database pool error: \w+)$/,
      );
      for (const line of p.split("\n").slice(1)) expect(line).toMatch(/^\s+at /);
    }
    expect(printed.filter((p) => p.startsWith("worker claim failed"))).toEqual([]);

    // While A's lease ran: A left as it was (attempt recorded, no outcome), B done, one write each.
    expect(midway).toEqual({ a: "DISPATCHING", b: "SUCCEEDED", writes: [1, 1] });
    expect(idleAfterFailure).toBe(3);

    // After the lease: the same loop got a reconcile job for A, not a second dispatch.
    expect([writes[ten.A.site], writes[ten.B.site]]).toEqual([1, 1]);
    expect(memory.writes).toBe(2);
    expect([await attempts(a), await attempts(b)]).toEqual([1, 1]);
    expect([await execution(a), await execution(b)]).toEqual(["SUCCEEDED", "SUCCEEDED"]);
    const jobsOfA = await queryRows<{ kind: string; status: string; claims: number }>(
      pgx.admin,
      sql`select kind, status, claims from jobs
           where action_id = ${a} and kind in ('dispatch', 'reconcile') order by kind`,
    );
    expect(jobsOfA).toEqual([
      { kind: "dispatch", status: "cancelled", claims: 1 },
      { kind: "reconcile", status: "done", claims: 1 },
    ]);
    const events = await queryRows<{ f: string | null; t: string; source: string; r: string }>(
      pgx.admin,
      sql`select from_status as f, to_status as t, source, reason as r from action_events
           where action_id = ${a} and axis = 'execution'`,
    );
    // A went through UNKNOWN by the database's own lease rule, and was dispatched once.
    expect(events.filter((e) => e.t === "UNKNOWN")).toEqual([
      { f: "DISPATCHING", t: "UNKNOWN", source: "claim_jobs", r: "lease_expired" },
    ]);
    expect(events.filter((e) => e.t === "DISPATCHING")).toHaveLength(1);
    expect(events.filter((e) => e.t === "SUCCEEDED").map((e) => e.f)).toEqual(["UNKNOWN"]);
  });
});

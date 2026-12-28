// REAL POSTGRES, F14-27: the worker's database path goes silent (bytes dropped, no close) under the
// real loop and the worker's own pool. The watchdog notices. A database that refuses is not a stall: the
// loop goes on asking. Two tenants, each with its queue; the loop is stopped before anything is asserted.
import { type AddressInfo, type Socket, connect, createServer } from "node:net";
import * as schema from "@levyrail/db";
import { decideApproval, openWorkflow, proposeAction, withOrg } from "@levyrail/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { runLoop } from "../src/index.js";
import { createWorkerPool } from "../src/main.js";
import { watchdog } from "../src/watchdog.js";
import { T0, type Tenant, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { MemoryCms } from "./cms.js";

const LIMIT_MS = 1_500;

describePg("worker: the database path goes silent under the loop (real Postgres)", () => {
  let pgx: FreshPostgres;
  const memory = new MemoryCms();
  const ten = {} as Record<"A" | "B", Tenant>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(pgx.app, org, (tx) => tenant(tx, k, 20, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  async function approved(t: Tenant) {
    const key = `wd${String(n++)}`;
    return withOrg(pgx.app, t.org, async (tx) => {
      const c = { orgId: t.org, agentId: t.agent };
      const w = await openWorkflow(tx, c, { idempotencyKey: key, siteId: t.site }, T0);
      const p = await proposeAction(
        tx,
        memory,
        c,
        { idempotencyKey: key, workflowId: w.workflowId, title: "T", content: "B", expiresAt: new Date(T0.getTime() + 3_600_000) }, // prettier-ignore
        T0,
      );
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        p.actionId,
        { decision: "approve", snapshotHash: p.snapshotHash },
        T0,
      );
    });
  }

  /** The loop behind a local proxy: `silent` drops every byte both ways, `refuse` ends connections. */
  async function run(
    during: (path: { silent: boolean; refuse: () => void; stalls: () => number }) => Promise<void>,
  ) {
    const target = new URL(pgx.adminPool.options.connectionString ?? "");
    const onStall = vi.fn();
    const open = new Set<Socket>();
    const path = {
      silent: false,
      stalls: () => onStall.mock.calls.length,
      refuse: () => {
        server.close();
        for (const s of open) s.destroy();
      },
    };
    const server = createServer((down) => {
      const up = connect(Number(target.port || 5432), target.hostname);
      for (const s of [down, up]) {
        open.add(s);
        s.on("error", () => undefined);
        s.on("close", () => open.delete(s));
      }
      down.on("data", (b) => path.silent || up.write(b));
      up.on("data", (b) => path.silent || down.write(b));
      down.on("close", () => up.destroy());
      up.on("close", () => down.destroy());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = new URL(target);
    url.hostname = "127.0.0.1";
    url.port = String((server.address() as AddressInfo).port);
    const pool = createWorkerPool(url.toString(), 300);
    pool.on("connect", (c) => void c.query("set role levyrail_worker").catch(() => undefined));
    const stop = new AbortController();
    const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dog = watchdog(LIMIT_MS, onStall, 100);
    const loop = runLoop(
      {
        db: drizzle(pool, { schema }),
        reader: memory,
        writer: memory,
        now: () => new Date(T0.getTime() + 60_000),
        jobBudgetMs: 35_000,
      },
      { leaseSeconds: 60, pollMs: 50, batch: 10, progress: dog.progress },
      stop.signal,
    ).catch(() => undefined);
    try {
      await during(path);
      return { stalls: path.stalls(), said: said.mock.calls.map((c) => String(c[0])) };
    } finally {
      dog.stop();
      stop.abort();
      path.refuse();
      await loop;
      await pool.end();
      said.mockRestore();
    }
  }
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("a silent path is a stall, after both tenants' actions were done on the healthy one", async () => {
    const before = memory.writes;
    await approved(ten.A);
    await approved(ten.B);
    const r = await run(async (path) => {
      await vi.waitFor(() => {
        expect(memory.writes).toBe(before + 2);
      }, 10_000);
      await pause(2 * LIMIT_MS); // idle and healthy for longer than the limit
      expect(path.stalls()).toBe(0);
      path.silent = true;
      await pause(2 * LIMIT_MS);
    });
    expect(r.stalls).toBe(1);
  }, 30_000);

  it("a batch of slow jobs is not a stall: each job is a step", async () => {
    const before = memory.writes;
    await approved(ten.A);
    await approved(ten.B);
    const publish = memory.publishPost.bind(memory);
    const slow = vi.spyOn(memory, "publishPost").mockImplementation(async (site, r) => {
      await pause(LIMIT_MS - 500);
      return publish(site, r);
    });
    const r = await run(async () => {
      await vi.waitFor(() => {
        expect(memory.writes).toBe(before + 2);
      }, 10_000);
      await pause(500);
    });
    slow.mockRestore();
    expect(r.stalls).toBe(0);
  }, 30_000);

  it("a database that is away is not: the loop says so and asks again", async () => {
    const r = await run(async (path) => {
      await pause(300);
      path.refuse();
      await pause(3 * LIMIT_MS);
    });
    expect(r.said.filter((l) => l.includes("claim")).length).toBeGreaterThan(3);
    expect(r.stalls).toBe(0);
  }, 30_000);
});

// L1-1 (round 5, attacker): ONE org whose own site hangs must not hold back another org. Its
// `http_check` jobs each cost the 10 s read deadline, and each is a new job that never hung before,
// so the delay belongs to the org, not to a job. Real Postgres, real runLoop, a virtual clock that
// each hanging read moves by 10 s; lease 60 s, batch 10 and the default job budget, as in production.
import {
  actionSnapshot,
  createRegistry,
  customAdapter,
  httpRequestAdapter,
} from "@levyrail/actions-core";
import type { Json } from "@levyrail/contracts";
import {
  type Db,
  actionSnapshots,
  actions,
  apiKeys,
  budgets,
  costReservations,
  decideApproval,
  issueExecutionToken,
  modelOperations,
  openWorkflow,
  proposeAction,
  reportExecutionResult,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runLoop } from "../src/index.js";
import { type Tenant, authorize, hex, tenant } from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { MemoryCms } from "./cms.js";
import { ORDER_BODY, checkLookup, startHttpCheckSite } from "./http-check-site.js";

type K = "A" | "B";
const HOST = { A: "shop-a.example", B: "shop-b.example" } as const;

describePg("L1-1: one org whose own site hangs", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let site: Awaited<ReturnType<typeof startHttpCheckSite>>;
  const ten = {} as Record<K, Tenant & { budget: string; key: string }>;
  const registry = createRegistry([customAdapter, httpRequestAdapter]);
  const memory = new MemoryCms();
  let n = 0;

  beforeEach(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    site = await startHttpCheckSite();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
        .returning();
      const [key] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: org,
          prefix: `lr_test_hc00000${k.toLowerCase()}`,
          secretHash: hex(k),
          scopes: ["actions:write"],
          agentId: t.agent,
        })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "", key: key?.id ?? "" };
    }
  });
  afterEach(async () => {
    await site.close();
    await pgx.close();
  });

  /** A delegated action as the generic propose stores it, approved, with its hold. */
  async function proposed(k: K, payload: Record<string, Json>) {
    const t = ten[k];
    const name = `h${String(++n)}`;
    const adapter = registry.resolve("http.request", "delegated");
    if ("refused" in adapter) throw new Error(adapter.refused);
    const prepared = adapter.prepare(payload);
    const expiresAt = new Date(Date.now() + 3 * 3_600_000);
    const { snapshot, hash } = actionSnapshot({
      action_type: "http.request",
      execution_mode: "delegated",
      org_id: t.org,
      agent_id: t.agent,
      payload_schema: prepared.payload_schema,
      payload: prepared.payload,
      target: prepared.target,
      estimate: {
        state: "known",
        amount_micros: "1000",
        currency: "USD",
        basis: "customer_estimate",
      },
      expires_at: expiresAt.toISOString(),
    });
    return withOrg(app, t.org, async (tx) => {
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: t.org,
          type: "http.request",
          agentId: t.agent,
          apiKeyId: t.key,
          idempotencyKey: name,
          fingerprint: hex(name),
          targetKind: "generic",
          executionMode: "delegated",
          plannedChecks: adapter.verification_plan(snapshot).map((c) => c.check),
          snapshotSchema: snapshot.schema,
          snapshotHash: hash,
          expiresAt,
        })
        .returning();
      if (a === undefined) throw new Error("no action");
      await tx.insert(actionSnapshots).values({
        orgId: t.org,
        actionId: a.id,
        schemaVersion: snapshot.schema,
        content: snapshot,
        hash,
      });
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: t.org,
          kind: "action",
          actionId: a.id,
          currency: "USD",
          costCapMicros: 1_000n,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: t.org,
        budgetId: t.budget,
        operationId: op?.id ?? "",
        amountMicros: 1_000n,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      await authorize(tx, t, a);
      return a.id;
    });
  }
  /** Token, then a live `succeeded` report that asks for verification. */
  async function reported(k: K, action: string) {
    const t = ten[k];
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${action}`);
    await withOrg(app, t.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: action,
        tokenId,
        apiKeyId: t.key,
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 300_000),
        idempotencyKey: `issue:${action}`,
      }),
    );
    await withOrg(app, t.org, (tx) =>
      reportExecutionResult(tx, {
        actionId: action,
        tokenId,
        tokenHash,
        apiKeyId: t.key,
        outcome: "succeeded",
        externalActionId: null,
        cost: { state: "reported", items: [] },
        idempotencyKey: `report:${action}`,
        fingerprint: hex(`report:${action}`),
        verify: true,
      }),
    );
  }
  const checked = async (k: K, body = ORDER_BODY) => {
    const url = site.url(HOST[k], "/orders/1");
    const id = await proposed(k, {
      method: "POST",
      url,
      summary: "s",
      verification: { check: "http_check", url, expect: { status: 200, body_contains: body } },
    });
    await reported(k, id);
    return id;
  };
  /** An approved publish on the healthy site of `k`. */
  async function publish(k: K) {
    const t = ten[k];
    const at = new Date();
    return withOrg(app, t.org, async (tx) => {
      const agent = { orgId: t.org, agentId: t.agent };
      const w = await openWorkflow(tx, agent, { idempotencyKey: "p", siteId: t.site }, at);
      const p = await proposeAction(
        tx,
        memory,
        agent,
        {
          idempotencyKey: "p",
          workflowId: w.workflowId,
          title: "T",
          content: "C",
          expiresAt: new Date(at.getTime() + 3 * 3_600_000),
        },
        at,
      );
      await decideApproval(
        tx,
        { orgId: t.org, userId: t.user },
        p.actionId,
        { decision: "approve", snapshotHash: p.snapshotHash },
        at,
      );
      return p.actionId;
    });
  }

  // One hang is the control: it shows that B's two jobs end when nothing holds them back.
  // 40 checks of 4.9 s each: no single read passes SLOW_ORG_MS, their sum per lease does (C14).
  it.each([
    [1, 10_000],
    [20, 10_000],
    [40, 4_900],
  ])("%i hanging checks of A (%i ms each): B's jobs are done within two leases", async (nA, ms) => {
    for (let i = 0; i < nA; i++) await checked("A");
    const check = await checked("B");
    const dispatch = await publish("B");
    let clock = Date.now() + 1_000;
    const end = clock + 2 * 60_000;
    let hangs = 0;
    const stop = new AbortController();
    const now = () => {
      if (clock >= end) stop.abort();
      return new Date(clock);
    };
    await runLoop(
      {
        db: pgx.worker,
        reader: memory,
        writer: memory,
        now,
        publicCheck: {
          devPrivateHosts: new Set<string>(Object.values(HOST)),
          ca: site.ca,
          env: { LEVYRAIL_ENV: "development" },
          lookup: (host) => {
            if (host !== HOST.A) return checkLookup(host);
            hangs++;
            clock += ms; // the read deadline passes
            return Promise.reject(new Error("no answer"));
          },
        },
      },
      { leaseSeconds: 60, pollMs: 1000, batch: 10 },
      stop.signal,
      async (ms) => {
        clock += ms;
        if (clock >= end) stop.abort();
        await new Promise((r) => setTimeout(r, 0));
      },
    );
    const [b] = await queryRows<{ check: string; publish: string }>(
      pgx.admin,
      sql`select (select verification_status from actions where id = ${check}::uuid) as check,
                 (select execution_status from actions where id = ${dispatch}::uuid) as publish`,
    );
    expect(hangs).toBeGreaterThan(0);
    expect(b).toEqual({ check: "VERIFIED", publish: "SUCCEEDED" });
  });

  // C14's gate finding on #2606: quick reads must not add up to "slow". One healthy org alone, 30
  // checks that each take 0.7 s and verify: all are read in about their own time (21 s on main),
  // not held back a lease at a time.
  it("one healthy org with 30 checks of 0.7 s each: all verified in about their reading time", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) ids.push(await checked("A"));
    let clock = Date.now() + 1_000;
    const start = clock;
    const end = clock + 45_000;
    let reads = 0;
    const stop = new AbortController();
    const now = () => {
      if (clock >= end) stop.abort();
      return new Date(clock);
    };
    await runLoop(
      {
        db: pgx.worker,
        reader: memory,
        writer: memory,
        now,
        publicCheck: {
          devPrivateHosts: new Set<string>(Object.values(HOST)),
          ca: site.ca,
          env: { LEVYRAIL_ENV: "development" },
          lookup: (host) => {
            reads++;
            clock += 700; // a working site that answers in 0.7 s
            if (reads >= 30) stop.abort();
            return checkLookup(host);
          },
        },
      },
      { leaseSeconds: 60, pollMs: 1000, batch: 10 },
      stop.signal,
      async (ms) => {
        clock += ms;
        if (clock >= end) stop.abort();
        await new Promise((r) => setTimeout(r, 0));
      },
    );
    const rows = await queryRows<{ v: string }>(
      pgx.admin,
      sql`select verification_status as v from actions where id::text in ${ids}`,
    );
    expect(reads).toBe(30);
    expect(rows.filter((r) => r.v === "VERIFIED")).toHaveLength(30);
    expect(clock - start).toBeLessThan(45_000);
  });
});

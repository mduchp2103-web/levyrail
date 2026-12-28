// REAL POSTGRES, F16-52 (round 5, L5): a verify job whose stored plan is not the plan the worker
// computes now (proposed under an older build) is ended once it has been claimed
// UNPLANNED_END_CLAIMS times (a deploy's span), with nothing read
// and nothing stored: the action stays NOT_CHECKED (ADR-006 §7.2 item 6). Before, the job was
// left claimed and handed out again every lease, for ever. Fixtures as in verify-http-run.
import {
  actionSnapshot,
  createRegistry,
  customAdapter,
  httpRequestAdapter,
} from "@levyrail/actions-core";
import type { Json } from "@levyrail/contracts";
import {
  type ClaimedJob,
  type Db,
  actionSnapshots,
  actions,
  apiKeys,
  budgets,
  claimJobs,
  costReservations,
  issueExecutionToken,
  modelOperations,
  reportExecutionResult,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { runVerify } from "../src/verify/index.js";
import { UNPLANNED_END_CLAIMS } from "../src/verify/run.js";
import {
  T0,
  type Tenant,
  authorize,
  hex,
  tenant,
} from "../../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { checkLookup, startHttpCheckSite } from "./http-check-site.js";

type K = "A" | "B";
const HOST = { A: "shop-a.example", B: "shop-b.example" } as const;

describePg("F16-52: a verify job whose plan changed ends (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let site: Awaited<ReturnType<typeof startHttpCheckSite>>;
  const ten = {} as Record<K, Tenant & { budget: string; key: string }>;
  const registry = createRegistry([customAdapter, httpRequestAdapter]);
  let n = 0;

  beforeAll(async () => {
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
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
  });

  const deps = (withRegistry = true) => ({
    db: pgx.worker,
    reader: null as never, // a generic action never reads a CMS
    now: () => new Date(),
    ...(withRegistry ? { registry } : {}),
    publicCheck: {
      devPrivateHosts: new Set<string>(Object.values(HOST)),
      ca: site.ca,
      lookup: checkLookup,
      env: { LEVYRAIL_ENV: "development" },
    },
  });

  /** A delegated action as the generic propose stores it, approved, with its hold. */
  async function proposed(k: K, type: string, payload: Record<string, Json>, plan?: string[]) {
    const t = ten[k];
    const name = `h${String(++n)}`;
    const adapter = registry.resolve(type, "delegated");
    if ("refused" in adapter) throw new Error(adapter.refused);
    const prepared = adapter.prepare(payload);
    const { snapshot, hash } = actionSnapshot({
      action_type: type,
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
      expires_at: new Date(T0.getTime() + 3_600_000).toISOString(),
    });
    return withOrg(app, t.org, async (tx) => {
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: t.org,
          type,
          agentId: t.agent,
          apiKeyId: t.key,
          idempotencyKey: name,
          fingerprint: hex(name),
          targetKind: "generic",
          executionMode: "delegated",
          plannedChecks: plan ?? adapter.verification_plan(snapshot).map((c) => c.check),
          snapshotSchema: snapshot.schema,
          snapshotHash: hash,
          expiresAt: new Date(T0.getTime() + 3_600_000),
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
  /** Token, then a live `succeeded` report that asks for verification; returns the verify job. */
  async function reported(k: K, action: string): Promise<ClaimedJob> {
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
    const [job] = (await claimJobs(app, new Date(Date.now() + 1_000), 60, 100, ["verify"])).filter(
      (j) => j.actionId === action,
    );
    if (job === undefined) throw new Error("no verify job");
    return job;
  }
  const request = (k: K, path: string, expect: Json): Record<string, Json> => ({
    method: "POST",
    url: site.url(HOST[k], "/orders"),
    summary: "Create order 1234",
    verification: { check: "http_check", url: site.url(HOST[k], path), expect },
  });
  const state = async (id: string) =>
    (
      await queryRows<{ v: string; level: string | null }>(
        pgx.admin,
        sql`select verification_status as v, evidence_level as level from actions where id = ${id}`,
      )
    )[0];
  const rows = (id: string) =>
    pgx.admin.select().from(verificationResults).where(eq(verificationResults.actionId, id));

  const job = async (id: string) =>
    (
      await queryRows<{ status: string; claims: number }>(
        pgx.admin,
        sql`select status, claims from jobs where action_id = ${id}::uuid and kind = 'verify'`,
      )
    )[0];

  it("a stored plan that is not the computed one: the job ends, nothing read, nothing stored", async () => {
    const cases: [string, string, Record<string, Json>, string[]][] = [
      [
        "http.request with another stored plan",
        "http.request",
        request("A", "/orders/1", { status: 200, body_contains: "shipped" }),
        ["public_url"],
      ],
      // Stored under an older build that planned a check; this build plans none.
      [
        "http.request planned, none now",
        "http.request",
        { method: "POST", url: `https://api.${HOST.A}/orders`, summary: "Create order" },
        ["http_check"],
      ],
    ];
    for (const [what, type, payload, plan] of cases) {
      for (const k of ["A", "B"] as const) {
        const id = await proposed(k, type, payload, plan);
        const held = await reported(k, id);
        // Within a deploy's span another build may still run it: left claimed.
        expect(await runVerify(deps(), held), what).toBe("skipped");
        expect(await job(id), what).toMatchObject({ status: "claimed" });
        // From the UNPLANNED_END_CLAIMS-th claim on, it ends.
        expect(await runVerify(deps(), { ...held, claims: UNPLANNED_END_CLAIMS }), what).toBe(
          "skipped",
        );
        expect(await job(id), what).toMatchObject({ status: "done" });
        expect(await state(id), what).toEqual({ v: "NOT_CHECKED", level: "self_reported" });
        expect(await rows(id), what).toEqual([]);
      }
    }
    expect(site.seen).toEqual([]);
  });

  it("a job whose claim is no longer held is not ended by another worker's stale token", async () => {
    const id = await proposed(
      "B",
      "http.request",
      request("B", "/orders/1", { status: 200, body_contains: "shipped" }),
      ["public_url"],
    );
    const held = await reported("B", id);
    expect(
      await runVerify(deps(), {
        ...held,
        claims: UNPLANNED_END_CLAIMS,
        claimToken: crypto.randomUUID(),
      }),
    ).toBe("claim_lost");
    expect(await job(id)).toMatchObject({ status: "claimed" });
  });
});

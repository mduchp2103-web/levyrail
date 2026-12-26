// REAL POSTGRES: the verify job of a generic, delegated action (docs/lev-013/spec.md §5) on two
// tenants, each with its own shop host: propose rows as the generic propose writes them (snapshot
// and plan from the adapter), token, live report, then `http_check` through a local HTTPS server.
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
import { ORDER_BODY, checkLookup, startHttpCheckSite } from "./http-check-site.js";

type K = "A" | "B";
const HOST = { A: "shop-a.example", B: "shop-b.example" } as const;

describePg("verify job of a generic action: http_check (real Postgres)", () => {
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

  it("pass → VERIFIED with one stored http_check row; each tenant's check reads only its own declared URL", async () => {
    for (const k of ["A", "B"] as const) {
      site.seen.length = 0;
      const id = await proposed(
        k,
        "http.request",
        request(k, "/orders/1234", {
          status: 200,
          body_contains: `shipped ✓ — Zażółć @${HOST[k]}`,
        }),
      );
      expect(await state(id)).toEqual({ v: "NOT_CHECKED", level: null });
      const job = await reported(k, id);
      expect(await state(id)).toEqual({ v: "NOT_CHECKED", level: "self_reported" });
      expect(await runVerify(deps(), job)).toBe("VERIFIED");
      expect(await state(id)).toEqual({ v: "VERIFIED", level: "verified" });
      const stored = await rows(id);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        orgId: ten[k].org,
        jobId: job.jobId,
        check: "http_check",
        result: "pass",
        addressClass: "dev_allowed",
      });
      expect(stored[0]?.evidence).toMatchObject({
        url: site.url(HOST[k], "/orders/1234"),
        http_status: 200,
        checks: { status: true, body_contains: true, body_sha256: null },
        error: null,
      });
      expect(JSON.stringify(stored[0]?.evidence)).not.toContain(ORDER_BODY);
      // Only this tenant's shop was read.
      expect(site.seen.map((s) => s.host)).toEqual([HOST[k]]);
    }
  });

  it("a proven mismatch → FAILED; anything undecided → UNKNOWN; the level stays self_reported", async () => {
    const wrong = await proposed(
      "A",
      "http.request",
      request("A", "/orders/1", { status: 200, body_contains: "cancelled" }),
    );
    expect(await runVerify(deps(), await reported("A", wrong))).toBe("FAILED");
    expect(await state(wrong)).toEqual({ v: "FAILED", level: "self_reported" });
    expect((await rows(wrong)).map((r) => r.result)).toEqual(["fail"]);
    for (const [k, path] of [
      ["B", "/missing"],
      ["A", "/created"],
      ["A", "/to-other-host"],
    ] as const) {
      const id = await proposed(
        k,
        "http.request",
        request(k, path, { status: 200, body_contains: path === "/created" ? "made" : "shipped" }),
      );
      expect(await runVerify(deps(), await reported(k, id)), path).toBe("UNKNOWN");
      expect(await state(id)).toEqual({ v: "UNKNOWN", level: "self_reported" });
      expect((await rows(id)).map((r) => `${r.check}:${r.result}`)).toEqual(["http_check:unknown"]);
    }
    // A's check was redirected to B's shop: B's shop never got that request.
    expect(site.seen.filter((x) => x.host === HOST.B).map((x) => x.path)).toEqual(["/missing"]);
  });

  it("nothing to check, or a plan that is not the snapshot's: never VERIFIED, nothing read, nothing stored", async () => {
    const cases: [string, string, Record<string, Json>, string[] | undefined][] = [
      ["custom.*", "custom.ship_order", { anything: 1 }, undefined],
      [
        "http.request without verification",
        "http.request",
        { method: "POST", url: `https://api.${HOST.A}/orders`, summary: "Create order" },
        undefined,
      ],
      // The stored plan names a check the approved snapshot does not declare.
      ["custom.* with a forged plan", "custom.ship_order", { anything: 1 }, ["http_check"]],
      [
        "http.request with another stored plan",
        "http.request",
        request("A", "/orders/1", { status: 200, body_contains: "shipped" }),
        ["public_url"],
      ],
    ];
    for (const [what, type, payload, plan] of cases) {
      for (const k of ["A", "B"] as const) {
        const id = await proposed(k, type, payload, plan);
        expect(await runVerify(deps(), await reported(k, id)), what).toBe("skipped");
        expect(await state(id), what).toEqual({ v: "NOT_CHECKED", level: "self_reported" });
        expect(await rows(id), what).toEqual([]);
      }
    }
    expect(site.seen).toEqual([]);
    // Without a registry (a worker built before A4.3) a generic action is not verified either.
    const id = await proposed(
      "A",
      "http.request",
      request("A", "/orders/1", { status: 200, body_contains: "shipped" }),
    );
    const old = deps(false);
    expect(await runVerify(old, await reported("A", id))).toBe("skipped");
    expect(site.seen).toEqual([]);
  });

  it("a job of tenant A never verifies tenant B's action", async () => {
    const a = await proposed(
      "A",
      "http.request",
      request("A", "/orders/1", { status: 200, body_contains: "shipped" }),
    );
    const b = await proposed(
      "B",
      "http.request",
      request("B", "/orders/1", { status: 200, body_contains: "shipped" }),
    );
    const jobA = await reported("A", a);
    await reported("B", b);
    // A's claim pointed at B's action: no row of B is visible under A's org.
    expect(await runVerify(deps(), { ...jobA, actionId: b })).toBe("skipped");
    expect(await state(b)).toEqual({ v: "NOT_CHECKED", level: "self_reported" });
    expect(await rows(b)).toEqual([]);
    expect(site.seen).toEqual([]);
    expect(await runVerify(deps(), jobA)).toBe("VERIFIED");
  });
});

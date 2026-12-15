// REAL POSTGRES + a fake Stripe over HTTPS: the verify job of a delegated `stripe.refund`
// (docs/debut/f1-connectors-spec.md §4a, §8.2, §8.3) from the stored plan to the stored evidence
// and the evidence key. Two tenants; A has a Stripe account, B has none.
import { randomBytes } from "node:crypto";
import { actionSnapshot, createRegistry, customAdapter } from "@levyrail/actions-core";
import { stripeRefundAdapter } from "@levyrail/connectors-verified";
import type { Json } from "@levyrail/contracts";
import {
  type ClaimedJob,
  type Db,
  actionSnapshots,
  actions,
  apiKeys,
  budgets,
  claimJobs,
  connectConnectorAccount,
  costReservations,
  issueExecutionToken,
  modelOperations,
  reportExecutionResult,
  sealConnectorSecret,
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
import { PROVIDER_HOSTS, providerLookup, startConnectorSite } from "./connector-site.js";

type K = "A" | "B";

describePg("verify job of a delegated stripe.refund: connector_read (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  const ten = {} as Record<K, Tenant & { budget: string; key: string }>;
  const registry = createRegistry([stripeRefundAdapter, customAdapter]);
  const key = { id: "k1", key: randomBytes(32) };
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    site = await startConnectorSite();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, `Cv${k}`);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
        .returning();
      const [apiKey] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: org,
          prefix: `lr_test_cv00000${k.toLowerCase()}`,
          secretHash: hex(`cv${k}`),
          scopes: ["actions:write"],
          agentId: t.agent,
        })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "", key: apiKey?.id ?? "" };
    }
    const id = crypto.randomUUID();
    const binding = { orgId: ten.A.org, accountId: id, provider: "stripe" as const, host: null };
    await connectConnectorAccount(app, ten.A.org, {
      id,
      userId: ten.A.user,
      provider: "stripe",
      label: "Main",
      host: null,
      sealed: sealConnectorSecret(key, binding, "rk_test_A"),
    });
  });
  afterAll(async () => {
    await site.close();
    await pgx.close();
  });
  beforeEach(() => {
    site.seen.length = 0;
    site.routes.clear();
  });

  const deps = () => ({
    db: pgx.worker,
    reader: null as never, // a generic action never reads a CMS
    now: () => new Date(),
    registry,
    connector: { key, devPort: site.port },
    publicCheck: {
      devPrivateHosts: new Set<string>(PROVIDER_HOSTS),
      ca: site.ca,
      lookup: providerLookup,
      env: { LEVYRAIL_ENV: "development" },
    },
  });

  /** A delegated action as the generic propose stores it, approved, with its hold. */
  async function proposed(k: K, type: string, payload: Record<string, Json>, plan?: string[]) {
    const t = ten[k];
    const name = `c${String(++n)}`;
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
  async function reported(
    k: K,
    action: string,
    externalActionId: string | null = null,
  ): Promise<ClaimedJob> {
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
        externalActionId,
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
  const refundOf = (pi: string): Record<string, Json> => ({
    payment_intent: pi,
    amount: { amount_micros: "5000000", currency: "USD" },
    reason: "requested_by_customer",
  });
  const later = () => Math.floor(Date.now() / 1000) + 5;
  const serve = (pi: string, data: unknown[]) =>
    site.routes.set(`api.stripe.com /v1/refunds?payment_intent=${pi}&limit=100`, {
      status: 200,
      json: { object: "list", has_more: false, data },
    });
  const refund = (id: string, pi: string, created: number, amount = 500) => ({
    id,
    amount,
    currency: "usd",
    status: "succeeded",
    created,
    payment_intent: pi,
    charge: null,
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
  const keys = (org: string) =>
    queryRows<{ object_id: string; action_id: string }>(
      pgx.admin,
      sql`select object_id, action_id from connector_evidence_keys where org_id = ${org} order by recorded_at`,
    );

  it("A's refund is VERIFIED through A's account; the evidence holds ids and amounts only and takes the key", async () => {
    const id = await proposed("A", "stripe.refund", refundOf("pi_1"));
    const job = await reported("A", id, "re_1");
    serve("pi_1", [refund("re_1", "pi_1", later())]);
    expect(await runVerify(deps(), job)).toBe("VERIFIED");
    expect(await state(id)).toEqual({ v: "VERIFIED", level: "verified" });
    const stored = await rows(id);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ check: "connector_read", result: "pass", jobId: job.jobId });
    expect(Object.keys(stored[0]?.evidence as object).sort()).toEqual(
      [
        "amount_minor",
        "created_at",
        "currency",
        "error",
        "failed",
        "fetched_at",
        "matched_by",
        "object_id",
        "object_status",
        "provider",
        "verdict",
      ].sort(),
    );
    expect(stored[0]?.evidence).toMatchObject({
      provider: "stripe",
      verdict: "pass",
      object_id: "re_1",
      amount_minor: "500",
      currency: "USD",
      matched_by: "reported",
    });
    expect(JSON.stringify(stored)).not.toContain("rk_test_A");
    expect(await keys(ten.A.org)).toEqual([{ object_id: "re_1", action_id: id }]);
    expect(site.seen.every((x) => x.method === "GET" && x.host === "api.stripe.com")).toBe(true);
  });

  it("a second action naming the same refund ends FAILED with object_reused, never VERIFIED", async () => {
    const id = await proposed("A", "stripe.refund", refundOf("pi_1"));
    const job = await reported("A", id, "re_1");
    serve("pi_1", [refund("re_1", "pi_1", later())]);
    expect(await runVerify(deps(), job)).toBe("FAILED");
    const [row] = await rows(id);
    expect(row).toMatchObject({ check: "connector_read", result: "fail" });
    expect(row?.evidence).toMatchObject({ verdict: "mismatch", failed: "object_reused" });
    expect((await keys(ten.A.org)).map((k) => k.object_id)).toEqual(["re_1"]);
  });

  it("a refund made before the token, of another amount, or of another payment never verifies", async () => {
    const cases: [string, unknown, string][] = [
      ["pi_2", refund("re_2", "pi_2", later() - 3600), "object_older_than_token"],
      ["pi_3", refund("re_3", "pi_3", later(), 499), "amount"],
    ];
    for (const [pi, object, failed] of cases) {
      const id = await proposed("A", "stripe.refund", refundOf(pi));
      const job = await reported("A", id, pi.replace("pi_", "re_"));
      serve(pi, [object]);
      expect(await runVerify(deps(), job)).toBe("FAILED");
      expect((await rows(id))[0]?.evidence).toMatchObject({ verdict: "mismatch", failed });
    }
    // The agent reports a refund of ANOTHER payment: read by id, seen as such.
    const id = await proposed("A", "stripe.refund", refundOf("pi_4"));
    const job = await reported("A", id, "re_other");
    serve("pi_4", []);
    site.routes.set("api.stripe.com /v1/refunds/re_other", {
      status: 200,
      json: refund("re_other", "pi_OTHER", later()),
    });
    expect(await runVerify(deps(), job)).toBe("FAILED");
    expect((await rows(id))[0]?.evidence).toMatchObject({ failed: "wrong_parent" });
    expect((await keys(ten.A.org)).map((k) => k.object_id)).toEqual(["re_1"]);
  });

  it("B has no account: UNKNOWN with no_credential, nothing is sent; Stripe down is UNKNOWN too", async () => {
    const idB = await proposed("B", "stripe.refund", refundOf("pi_1"));
    const jobB = await reported("B", idB, "re_1");
    serve("pi_1", [refund("re_1", "pi_1", later())]);
    expect(await runVerify(deps(), jobB)).toBe("UNKNOWN");
    expect((await rows(idB))[0]).toMatchObject({ result: "unknown" });
    expect((await rows(idB))[0]?.evidence).toMatchObject({ error: "no_credential" });
    expect(await state(idB)).toEqual({ v: "UNKNOWN", level: "self_reported" });
    expect(site.seen).toEqual([]);
    expect(await keys(ten.B.org)).toEqual([]);

    const id = await proposed("A", "stripe.refund", refundOf("pi_5"));
    const job = await reported("A", id);
    site.routes.set("api.stripe.com /v1/refunds?payment_intent=pi_5&limit=100", {
      status: 503,
      text: "down",
    });
    expect(await runVerify(deps(), job)).toBe("UNKNOWN");
    expect((await rows(id))[0]?.evidence).toMatchObject({ error: "provider_unavailable" });
  });
});

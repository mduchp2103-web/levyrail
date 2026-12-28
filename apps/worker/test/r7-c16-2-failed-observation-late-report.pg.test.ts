// REAL POSTGRES + a fake Stripe over HTTPS, R7-C16-2 (low): the reconcile read of a delegated action
// whose execution is UNKNOWN is held back (`object_reused`) by another action's claim on the same
// object. A passing observation of an action whose check then FAILED claimed it too, so the action
// waited for a person: it no longer does. A late report (its token had ended) still holds the object,
// since the object can be its own (review at 37832c3e: otherwise a false VERIFIED, rules 5 and 6).
// The setup is that of observe-connector.pg.test.ts (F16-13). Two tenants, each with its Stripe account.
import { randomBytes } from "node:crypto";
import { actionSnapshot, createRegistry, customAdapter } from "@levyrail/actions-core";
import { stripeRefundAdapter, teamsPostMessageAdapter } from "@levyrail/connectors-verified";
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
  recordObservation,
  reportExecutionResult,
  sealConnectorSecret,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { runReconcile } from "../src/run.js";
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

describePg("reconcile job of a delegated stripe.refund: connector_read (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let site: Awaited<ReturnType<typeof startConnectorSite>>;
  const ten = {} as Record<K, Tenant & { budget: string; key: string }>;
  const registry = createRegistry([stripeRefundAdapter, teamsPostMessageAdapter, customAdapter]);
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
    for (const k of ["A", "B"] as const) {
      const id = crypto.randomUUID();
      const binding = { orgId: ten[k].org, accountId: id, provider: "stripe" as const, host: null };
      await connectConnectorAccount(app, ten[k].org, {
        id,
        userId: ten[k].user,
        provider: "stripe",
        label: "Main",
        host: null,
        sealed: sealConnectorSecret(key, binding, `rk_test_${k}`),
      });
    }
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
  async function proposed(k: K, type: string, payload: Record<string, Json>) {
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
          plannedChecks: adapter.verification_plan(snapshot).map((c) => c.check),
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
  /** Token, then a live report; the job it queues is claimed by `claim`. */
  async function reported(
    k: K,
    action: string,
    outcome: "succeeded" | "unknown" | "failed",
    externalActionId: string | null = null,
  ): Promise<void> {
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
        outcome,
        externalActionId,
        cost: outcome !== "unknown" ? { state: "reported", items: [] } : { state: "unknown" },
        idempotencyKey: `report:${action}`,
        fingerprint: hex(`report:${action}`),
        ...(outcome === "succeeded" ? { verify: true } : {}),
      }),
    );
  }
  /** `claim_jobs` takes every due job of a kind: keep the ones nobody asked for yet. */
  const held = new Map<string, ClaimedJob>();
  async function claim(action: string, kind: "reconcile" | "verify"): Promise<ClaimedJob> {
    for (const j of await claimJobs(app, new Date(Date.now() + 1_000), 600, 100, [kind]))
      held.set(`${kind}:${j.actionId}`, j);
    const job = held.get(`${kind}:${action}`);
    held.delete(`${kind}:${action}`);
    if (job === undefined) throw new Error(`no ${kind} job`);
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
      await queryRows<{ exec: string; v: string; level: string | null }>(
        pgx.admin,
        sql`select execution_status as exec, verification_status as v, evidence_level as level from actions where id = ${id}`,
      )
    )[0];
  /** An approved refund of `pi` whose agent reported that it does not know what happened. */
  const lost = async (k: K, pi: string, externalActionId: string | null = null) => {
    const id = await proposed(k, "stripe.refund", refundOf(pi));
    await reported(k, id, "unknown", externalActionId);
    return id;
  };
  const reconcile = async (id: string) => runReconcile(deps(), await claim(id, "reconcile"));
  /** Records a passing read of one object for an action of B, as the worker does. */
  const seen = async (id: string, provider: string, object: string) => {
    const job = await claim(id, "reconcile");
    const read = {
      check: "connector_read",
      result: "present",
      addressClass: "public",
      evidence: { provider, object_id: object, verdict: "pass" },
      checkedAt: new Date(),
    } as const;
    return withOrg(pgx.worker, ten.B.org, (tx) => recordObservation(tx, job, read, new Date()));
  };

  it("a late report of the same refund by another action still holds it: the action waits for a person", async () => {
    for (const k of ["A", "B"] as const) {
      const other = await proposed(k, "stripe.refund", refundOf(`pi_l${k}`));
      await reported(k, other, "succeeded", `re_l${k}`);
      // The report came after its token had ended (late): the refund can still be that action's.
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`update execution_reports set late = true where action_id = ${other}::uuid`,
        );
      });
      const id = await lost(k, `pi_l${k}`);
      serve(`pi_l${k}`, [refund(`re_l${k}`, `pi_l${k}`, later())]);
      expect(await reconcile(id)).toBe("retry_scheduled");
      expect((await state(id))?.exec).toBe("UNKNOWN");
    }
  });

  it("a passing observation of an action whose check then failed stands in nobody's way", async () => {
    const other = await lost("B", "pi_f");
    expect(await seen(other, "stripe", "re_f")).toBe("succeeded");
    // Its check failed afterwards (the object changed after its read passed).
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update actions set verification_status = 'FAILED' where id = ${other}::uuid`,
      );
    });
    const id = await lost("B", "pi_f");
    serve("pi_f", [refund("re_f", "pi_f", later())]);
    expect(await reconcile(id)).toBe("succeeded");
    expect((await state(id))?.exec).toBe("SUCCEEDED");
    // Tenant A's identical refund was never held by B's rows.
    const a = await lost("A", "pi_f");
    expect(await reconcile(a)).toBe("succeeded");
  });
});

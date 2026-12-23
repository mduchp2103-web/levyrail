// REAL POSTGRES + a fake Stripe over HTTPS: a connector read records the account it was made with
// (ADR-037 §2), so receipt_publishable can judge it. The set-up is the one of
// connector-verify.pg.test.ts. Two tenants; A has a Stripe account, B has none.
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

describePg(
  "the reading account of a connector read, end to end (ADR-037 §2, real Postgres)",
  () => {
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
      const [job] = (
        await claimJobs(app, new Date(Date.now() + 1_000), 60, 100, ["verify"])
      ).filter((j) => j.actionId === action);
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
    const rows = (id: string) =>
      pgx.admin.select().from(verificationResults).where(eq(verificationResults.actionId, id));

    const accountOf = async (org: string) =>
      (
        await queryRows<{ id: string }>(
          pgx.admin,
          sql`select id from connector_accounts where org_id = ${org}::uuid and revoked_at is null`,
        )
      )[0]?.id;

    it("A's passed read stores A's live account on its row; a failed read stores it too", async () => {
      const id = await proposed("A", "stripe.refund", refundOf("pi_1"));
      const job = await reported("A", id, "re_1");
      serve("pi_1", [refund("re_1", "pi_1", later())]);
      expect(await runVerify(deps(), job)).toBe("VERIFIED");
      const account = await accountOf(ten.A.org);
      expect(account).toMatch(/^[0-9a-f-]{36}$/);
      expect((await rows(id)).map((r) => [r.result, r.connectorAccountId])).toEqual([
        ["pass", account],
      ]);
      const other = await proposed("A", "stripe.refund", refundOf("pi_2"));
      const second = await reported("A", other, "re_1");
      serve("pi_2", [refund("re_1", "pi_1", later())]);
      expect(await runVerify(deps(), second)).toBe("FAILED");
      expect((await rows(other)).map((r) => [r.result, r.connectorAccountId])).toEqual([
        ["fail", account],
      ]);
    });

    it("no read made, no account: B without one and a provider that is down store none", async () => {
      const idB = await proposed("B", "stripe.refund", refundOf("pi_1"));
      const jobB = await reported("B", idB, "re_1");
      serve("pi_1", [refund("re_1", "pi_1", later())]);
      expect(await runVerify(deps(), jobB)).toBe("UNKNOWN");
      expect((await rows(idB)).map((r) => r.connectorAccountId)).toEqual([null]);
      const id = await proposed("A", "stripe.refund", refundOf("pi_5"));
      const job = await reported("A", id);
      site.routes.set("api.stripe.com /v1/refunds?payment_intent=pi_5&limit=100", {
        status: 503,
        text: "down",
      });
      expect(await runVerify(deps(), job)).toBe("UNKNOWN");
      expect((await rows(id)).map((r) => r.connectorAccountId)).toEqual([null]);
    });

    it("once B has its own account, B's row holds B's account, never A's", async () => {
      const id = crypto.randomUUID();
      await connectConnectorAccount(app, ten.B.org, {
        id,
        userId: ten.B.user,
        provider: "stripe",
        label: "Main",
        host: null,
        sealed: sealConnectorSecret(
          key,
          { orgId: ten.B.org, accountId: id, provider: "stripe", host: null },
          "rk_test_B",
        ),
      });
      const idB = await proposed("B", "stripe.refund", refundOf("pi_9"));
      const jobB = await reported("B", idB, "re_9");
      serve("pi_9", [refund("re_9", "pi_9", later())]);
      expect(await runVerify(deps(), jobB)).toBe("VERIFIED");
      const a = await accountOf(ten.A.org);
      expect((await rows(idB)).map((r) => r.connectorAccountId)).toEqual([id]);
      expect(id).not.toBe(a);
    });
  },
);

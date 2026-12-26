// REAL POSTGRES, F12-1 (ADR-006 A1): the verify and observe jobs and `httpCheckIneligible`. Two
// tenants, each with its own shop host; the fixture is the one of verify-http-run.pg.test.ts.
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
  actionObservations,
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
import { runObserve } from "../src/observe.js";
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
import { checkLookup, startHttpCheckSite } from "./http-check-site.js";

type K = "A" | "B";
const HOST = { A: "shop-a.example", B: "shop-b.example" } as const;

describePg(
  "F12-1: the verify job refuses an http_check off the target or by status alone (real Postgres)",
  () => {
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

    const publicCheck = () => ({
      devPrivateHosts: new Set<string>(Object.values(HOST)),
      ca: site.ca,
      lookup: checkLookup,
      env: { LEVYRAIL_ENV: "development" },
    });
    const deps = () => ({
      db: pgx.worker,
      reader: null as never, // a generic action never reads a CMS
      now: () => new Date(),
      registry,
      publicCheck: publicCheck(),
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
    /** The stored plan and verification status of an action. */
    const planOf = async (id: string) =>
      (
        await queryRows<{ plan: string[] | null; v: string }>(
          pgx.admin,
          sql`select planned_checks as plan, verification_status as v from actions where id = ${id}`,
        )
      )[0];
    /** Token, then a `succeeded` report; the verify job it queued, if any. */
    async function reportedJob(k: K, action: string): Promise<ClaimedJob | undefined> {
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
      const verify = ((await planOf(action))?.plan ?? []).length > 0;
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
          // As the report route does (execution-result.ts): verify only with a stored plan.
          verify,
        }),
      );
      const [job] = (
        await claimJobs(app, new Date(Date.now() + 1_000), 60, 100, ["verify"])
      ).filter((j) => j.actionId === action);
      return job;
    }
    /** Token, then a report `unknown`: execution UNKNOWN; returns its reconcile job, if any. */
    async function unknownJob(k: K, action: string): Promise<ClaimedJob | undefined> {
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
          outcome: "unknown",
          externalActionId: null,
          cost: { state: "unknown" },
          idempotencyKey: `report:${action}`,
          fingerprint: hex(`report:${action}`),
        }),
      );
      const [job] = (
        await claimJobs(app, new Date(Date.now() + 1_000), 60, 100, ["reconcile"])
      ).filter((j) => j.actionId === action);
      return job;
    }
    async function reported(k: K, action: string): Promise<ClaimedJob> {
      const job = await reportedJob(k, action);
      if (job === undefined) throw new Error("no verify job");
      return job;
    }
    /** The action targets `on`'s site; its check reads `checkHost`'s. */
    const request = (on: K, checkHost: K, path: string, expect: Json): Record<string, Json> => ({
      method: "POST",
      url: site.url(HOST[on], "/orders"),
      summary: "Create order 1234",
      verification: { check: "http_check", url: site.url(HOST[checkHost], path), expect },
    });
    const state = async (id: string) =>
      (
        await queryRows<{ v: string; level: string | null }>(
          pgx.admin,
          sql`select verification_status as v, evidence_level as level from actions where id = ${id}`,
        )
      )[0];
    const execution = async (id: string) =>
      (
        await queryRows<{ exec: string }>(
          pgx.admin,
          sql`select execution_status as exec from actions where id = ${id}`,
        )
      )[0]?.exec;
    const rows = (id: string) =>
      pgx.admin.select().from(verificationResults).where(eq(verificationResults.actionId, id));

    const jobsOf = async (id: string) =>
      (
        await queryRows<{ kind: string }>(
          pgx.admin,
          sql`select kind from jobs where action_id = ${id} order by kind`,
        )
      ).map((j) => j.kind);

    const INELIGIBLE = [
      [
        "check_not_on_target",
        (k: K) =>
          request(k, k === "A" ? "B" : "A", "/orders/1234", {
            status: 200,
            body_contains: "shipped",
          }),
      ],
      ["check_status_only", (k: K) => request(k, k, "/orders/1234", { status: 200 })],
    ] as const;

    it.each(INELIGIBLE)(
      "%s, an older row whose stored plan names the check: the verify job is skipped, nothing read",
      async (_code, payload) => {
        for (const k of ["A", "B"] as const) {
          site.seen.length = 0;
          const id = await proposed(k, "http.request", payload(k), ["http_check"]);
          expect(await planOf(id)).toEqual({ plan: ["http_check"], v: "NOT_CHECKED" });
          expect(await runVerify(deps(), await reported(k, id))).toBe("skipped");
          expect((await state(id))?.v).not.toBe("VERIFIED");
          expect(await rows(id)).toEqual([]);
          expect(site.seen).toEqual([]);
        }
      },
    );

    it.each(
      INELIGIBLE.flatMap(([code, payload]) =>
        [[], ["http_check"]].map((plan) => [code, JSON.stringify(plan), payload, plan] as const),
      ),
    )(
      "%s, stored plan %s: nothing observed, nothing read, execution stays UNKNOWN",
      async (_code, _shown, payload, plan) => {
        for (const k of ["A", "B"] as const) {
          site.seen.length = 0;
          const id = await proposed(k, "http.request", payload(k), [...plan]);
          const job = await unknownJob(k, id);
          // An empty stored plan queues no reconcile job at all; an older row's job observes nothing.
          if (plan.length === 0) expect(job).toBeUndefined();
          else if (job === undefined) throw new Error("no reconcile job");
          else
            await runObserve(
              { db: pgx.worker, now: () => new Date(), registry, publicCheck: publicCheck() },
              job,
            );
          expect(
            await pgx.admin
              .select()
              .from(actionObservations)
              .where(eq(actionObservations.actionId, id)),
          ).toEqual([]);
          expect(site.seen).toEqual([]);
          expect(await execution(id)).toBe("UNKNOWN");
          expect((await state(id))?.v).not.toBe("VERIFIED");
        }
      },
    );

    it.each([
      [
        "check_not_on_target",
        (k: K) =>
          request(k, k === "A" ? "B" : "A", "/orders/1234", {
            status: 200,
            body_contains: "shipped",
          }),
      ],
      ["check_status_only", (k: K) => request(k, k, "/orders/1234", { status: 200 })],
    ] as const)(
      "%s: accepted, plan empty, NOT_CHECKED, no verify job, nothing read",
      async (_code, payload) => {
        for (const k of ["A", "B"] as const) {
          site.seen.length = 0;
          const id = await proposed(k, "http.request", payload(k));
          expect(await planOf(id)).toEqual({ plan: [], v: "NOT_CHECKED" });
          expect(await reportedJob(k, id)).toBeUndefined();
          expect(await jobsOf(id)).not.toContain("verify");
          expect(await state(id)).toEqual({ v: "NOT_CHECKED", level: "self_reported" });
          expect(await rows(id)).toEqual([]);
          expect(site.seen).toEqual([]);
        }
      },
    );

    it("control: on its own host, naming content: planned, VERIFIED, for each tenant", async () => {
      for (const k of ["A", "B"] as const) {
        site.seen.length = 0;
        const id = await proposed(k, "http.request", request(k, k, "/orders/1234", { status: 200, body_contains: `@${HOST[k]}` })); // prettier-ignore
        expect(await planOf(id)).toEqual({ plan: ["http_check"], v: "NOT_CHECKED" });
        expect(await runVerify(deps(), await reported(k, id))).toBe("VERIFIED");
        expect(await state(id)).toEqual({ v: "VERIFIED", level: "verified" });
        expect(site.seen.map((x) => x.host)).toEqual([HOST[k]]);
      }
    });
  },
);

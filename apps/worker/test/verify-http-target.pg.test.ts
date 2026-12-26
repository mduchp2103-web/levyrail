// REAL POSTGRES, F12-1 (ADR-006): the verify job and `httpCheckRefusal`. Two tenants, each with
// its own shop host; the fixture is the one of verify-http-run.pg.test.ts.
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
      const [job] = (
        await claimJobs(app, new Date(Date.now() + 1_000), 60, 100, ["verify"])
      ).filter((j) => j.actionId === action);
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
    const rows = (id: string) =>
      pgx.admin.select().from(verificationResults).where(eq(verificationResults.actionId, id));

    const errorOf = async (id: string) =>
      ((await rows(id))[0]?.evidence as { error?: unknown } | undefined)?.error;

    it("check_off_target: UNKNOWN, nothing read", async () => {
      for (const [on, other] of [
        ["A", "B"],
        ["B", "A"],
      ] as const) {
        site.seen.length = 0;
        const id = await proposed(on, "http.request", request(on, other, "/orders/1234", { status: 200, body_contains: "shipped" })); // prettier-ignore
        expect(await runVerify(deps(), await reported(on, id))).toBe("UNKNOWN");
        expect(await state(id)).toEqual({ v: "UNKNOWN", level: "self_reported" });
        expect((await rows(id)).map((r) => `${r.check}:${r.result}`)).toEqual([
          "http_check:unknown",
        ]);
        expect(await errorOf(id)).toBe("check_off_target");
        expect(site.seen).toEqual([]);
      }
    });

    it("check_status_only: UNKNOWN, nothing read", async () => {
      for (const k of ["A", "B"] as const) {
        site.seen.length = 0;
        const id = await proposed(
          k,
          "http.request",
          request(k, k, "/orders/1234", { status: 200 }),
        );
        expect(await runVerify(deps(), await reported(k, id))).toBe("UNKNOWN");
        expect(await state(id)).toEqual({ v: "UNKNOWN", level: "self_reported" });
        expect(await errorOf(id)).toBe("check_status_only");
        expect(site.seen).toEqual([]);
      }
    });

    it("control: VERIFIED, for each tenant", async () => {
      for (const k of ["A", "B"] as const) {
        site.seen.length = 0;
        const id = await proposed(k, "http.request", request(k, k, "/orders/1234", { status: 200, body_contains: `@${HOST[k]}` })); // prettier-ignore
        expect(await runVerify(deps(), await reported(k, id))).toBe("VERIFIED");
        expect(await state(id)).toEqual({ v: "VERIFIED", level: "verified" });
        expect(site.seen.map((s) => s.host)).toEqual([HOST[k]]);
      }
    });
  },
);

// REAL POSTGRES, R7API-3 (round 7 audit, low): every way the verify job of a generic action ends
// with nothing to record ends it after UNPLANNED_END_CLAIMS real claims, not only a changed plan
// (F16-52). An action whose type this build's registry does not resolve, or a worker with no
// registry, left the job "skipped" and claimed: it was handed out again every lease, for ever.
// Nothing is read and nothing is stored: the action stays NOT_CHECKED (docs/lev-013/spec.md §5).
// The claims are real: each lease runs out and claim_jobs hands the job out again.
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

describePg(
  "R7API-3: a verify job with nothing to record ends after real claims (real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let app: Db;
    let site: Awaited<ReturnType<typeof startHttpCheckSite>>;
    const ten = {} as Record<K, Tenant & { budget: string; key: string }>;
    const registry = createRegistry([customAdapter, httpRequestAdapter]);
    /** A build that no longer knows http.request. */
    const narrow = createRegistry([customAdapter]);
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

    /** Lets the lease of the job run out and claims it again, as the next worker would. */
    async function reclaimed(id: string, i: number): Promise<ClaimedJob> {
      const [j] = (
        await claimJobs(app, new Date(Date.now() + i * 120_000), 60, 100, ["verify"])
      ).filter((x) => x.actionId === id);
      if (j === undefined) throw new Error(`no claim ${String(i)}`);
      return j;
    }

    it("a type the registry does not resolve, or no registry: ends after UNPLANNED_END_CLAIMS real claims, nothing stored", async () => {
      const cases = [
        ["a build without http.request", () => ({ ...deps(), registry: narrow })],
        ["a worker with no registry", () => deps(false)],
        ["a changed plan (F16-52), with real claims", () => deps()],
      ] as const;
      for (const [what, d] of cases)
        for (const k of ["A", "B"] as const) {
          const id = await proposed(
            k,
            "http.request",
            request(k, "/orders/1", { status: 200, body_contains: "shipped" }),
            what.startsWith("a changed plan") ? ["public_url"] : undefined,
          );
          let held = await reported(k, id);
          for (let i = 1; held.claims < UNPLANNED_END_CLAIMS; i++) {
            expect(await runVerify(d(), held), what).toBe("skipped");
            expect(await job(id), what).toMatchObject({ status: "claimed" });
            held = await reclaimed(id, i);
          }
          expect(held.claims, what).toBe(UNPLANNED_END_CLAIMS);
          expect(await runVerify(d(), held), what).toBe("skipped");
          expect(await job(id), what).toMatchObject({
            status: "done",
            claims: UNPLANNED_END_CLAIMS,
          });
          expect(await state(id), what).toEqual({ v: "NOT_CHECKED", level: "self_reported" });
          expect(await rows(id), what).toEqual([]);
        }
      expect(site.seen).toEqual([]);
    });

    it("a stale claim is not ended by another worker's token, whatever the reason", async () => {
      const id = await proposed("A", "http.request", request("A", "/orders/1", { status: 200 }));
      const held = await reported("A", id);
      expect(
        await runVerify(
          { ...deps(), registry: narrow },
          { ...held, claims: UNPLANNED_END_CLAIMS, claimToken: crypto.randomUUID() },
        ),
      ).toBe("claim_lost");
      expect(await job(id)).toMatchObject({ status: "claimed" });
    });
  },
);

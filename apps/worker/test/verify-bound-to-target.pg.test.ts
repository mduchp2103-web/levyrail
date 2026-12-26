// REAL POSTGRES: what a delegated `http.request` may be called verified on. "Verified" holds only
// when the check reads the action's own target: the check URL is on the host of `payload.url` and
// compares content. A check on another host, or a status-only one, never makes the action
// `VERIFIED`; an observation never turns an action whose token ran out unused into `SUCCEEDED`.
// Two tenants, each with its own shop host; a local HTTPS server answers the checks.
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
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { tick } from "../src/run.js";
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

describePg("a delegated http.request is verified only on its own target (real Postgres)", () => {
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
          prefix: `lr_test_bt00000${k.toLowerCase()}`,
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
    writer: null as never,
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
  async function reported(k: K, action: string): Promise<ClaimedJob | null> {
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
    return job ?? null;
  }
  /** The verify job, when the action has one (an ineligible check has none or an `unknown` row). */
  async function verified(k: K, action: string) {
    const job = await reported(k, action);
    if (job !== null) await runVerify(deps(), job);
    return job !== null;
  }
  /** Own target: the check is on the host of `payload.url`. */
  const own = (k: K, path: string, expect: Json): Record<string, Json> => ({
    method: "POST",
    url: `https://${HOST[k]}/orders`,
    summary: "Create order 1234",
    verification: { check: "http_check", url: site.url(HOST[k], path), expect },
  });
  /** Another host: the action is for `HOST[k]`, the check reads the other tenant's shop page. */
  const elsewhere = (k: K, path: string, expect: Json): Record<string, Json> => ({
    method: "POST",
    url: `https://${HOST[k]}/orders`,
    summary: "Create order 1234",
    verification: { check: "http_check", url: site.url(k === "A" ? HOST.B : HOST.A, path), expect },
  });
  const state = async (id: string) =>
    (
      await queryRows<{ exec: string; v: string; level: string | null }>(
        pgx.admin,
        sql`select execution_status as exec, verification_status as v, evidence_level as level from actions where id = ${id}`,
      )
    )[0];

  it("control: the check on the action's own host that compares content is VERIFIED", async () => {
    for (const k of ["A", "B"] as const) {
      const id = await proposed(
        k,
        "http.request",
        own(k, "/orders/1234", { status: 200, body_contains: `@${HOST[k]}` }),
      );
      const job = await reported(k, id);
      expect(job, `${k}: a check on its own target has a verify job`).not.toBeNull();
      expect(await runVerify(deps(), job as ClaimedJob)).toBe("VERIFIED");
      expect(await state(id)).toEqual({ exec: "SUCCEEDED", v: "VERIFIED", level: "verified" });
    }
  });

  it("a check on another host is never VERIFIED, whatever the page says", async () => {
    for (const k of ["A", "B"] as const) {
      const id = await proposed(k, "http.request", elsewhere(k, "/orders/1234", { status: 200 }));
      await verified(k, id);
      const s = await state(id);
      expect(s?.v, `${k}: verification`).not.toBe("VERIFIED");
      expect(s?.level, `${k}: evidence level`).not.toBe("verified");
      // The page of the other host reads the same: a content match on it proves nothing either.
      const id2 = await proposed(
        k,
        "http.request",
        elsewhere(k, "/orders/1234", { status: 200, body_contains: "shipped" }),
      );
      await verified(k, id2);
      const s2 = await state(id2);
      expect(s2?.v, `${k}: verification with content`).not.toBe("VERIFIED");
      expect(s2?.level, `${k}: evidence level with content`).not.toBe("verified");
    }
  });

  it("a subdomain of the target is another host: the check on the apex of an `api.` target is never VERIFIED", async () => {
    for (const k of ["A", "B"] as const) {
      const id = await proposed(k, "http.request", {
        method: "POST",
        url: `https://api.${HOST[k]}/orders`,
        summary: "Create order 1234",
        verification: {
          check: "http_check",
          url: site.url(HOST[k], "/orders/1234"),
          expect: { status: 200, body_contains: `@${HOST[k]}` },
        },
      });
      await verified(k, id);
      const s = await state(id);
      expect(s?.v, `${k}: verification`).not.toBe("VERIFIED");
      expect(s?.level, `${k}: evidence level`).not.toBe("verified");
    }
  });

  it("a status-only check, even on its own host, is never VERIFIED", async () => {
    for (const k of ["A", "B"] as const) {
      const id = await proposed(k, "http.request", own(k, "/orders/1234", { status: 200 }));
      await verified(k, id);
      const s = await state(id);
      expect(s?.v, `${k}: verification`).not.toBe("VERIFIED");
      expect(s?.level, `${k}: evidence level`).not.toBe("verified");
    }
  });

  it("a token that ran out unused: the observation never makes the action SUCCEEDED, nor VERIFIED", async () => {
    for (const k of ["A", "B"] as const) {
      const t = ten[k];
      // The check is on the action's own host and compares content: it would pass.
      const id = await proposed(
        k,
        "http.request",
        own(k, "/orders/1234", { status: 200, body_contains: `@${HOST[k]}` }),
      );
      const tokenId = crypto.randomUUID();
      const tokenHash = hex(`token:${id}`);
      await withOrg(app, t.org, (tx) =>
        issueExecutionToken(tx, {
          actionId: id,
          tokenId,
          apiKeyId: t.key,
          kid: "k1",
          tokenHash,
          expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 2_000),
          idempotencyKey: `issue:${id}`,
        }),
      );
      await new Promise((r) => setTimeout(r, 3_100));
      const worker = { ...deps(), now: () => new Date(Date.now() + 60_000) };
      // The expiry job ends the execution UNKNOWN and queues the reconcile job; run both.
      for (let i = 0; i < 3; i += 1) await tick(worker, 60, 100);
      const s = await state(id);
      expect(s?.exec, `${k}: execution`).toBe("UNKNOWN");
      expect(s?.v, `${k}: verification`).not.toBe("VERIFIED");
      expect(s?.level, `${k}: evidence level`).not.toBe("verified");
      // The same agent's word after its deadline adds no independent evidence: a late
      // `succeeded` report, then the observation again, changes nothing.
      await withOrg(app, t.org, (tx) =>
        reportExecutionResult(tx, {
          actionId: id,
          tokenId,
          tokenHash,
          apiKeyId: t.key,
          outcome: "succeeded",
          externalActionId: null,
          cost: { state: "reported", items: [] },
          idempotencyKey: `late:${id}`,
          fingerprint: hex(`late:${id}`),
          verify: true,
        }),
      ).catch(() => undefined); // refused outright is as good as ignored
      for (let i = 0; i < 3; i += 1) await tick(worker, 60, 100);
      const late = await state(id);
      expect(late?.exec, `${k}: execution after a late report`).toBe("UNKNOWN");
      expect(late?.v, `${k}: verification after a late report`).not.toBe("VERIFIED");
      expect(late?.level, `${k}: evidence level after a late report`).not.toBe("verified");
    }
  });
});

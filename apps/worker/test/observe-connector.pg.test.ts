// REAL POSTGRES + a fake Stripe over HTTPS, F16-13: the reconcile job of a delegated `stripe.refund`
// whose execution is UNKNOWN (docs/lev-013/spec.md §5c, docs/debut/f1-connectors-spec.md §4a.3). A
// refund that is there lets one action leave UNKNOWN, and never a second one. Two tenants, each with
// its own Stripe account.
import { randomBytes } from "node:crypto";
import { actionSnapshot, createRegistry, customAdapter } from "@levyrail/actions-core";
import { stripeRefundAdapter, teamsPostMessageAdapter } from "@levyrail/connectors-verified";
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
  connectConnectorAccount,
  costReservations,
  issueExecutionToken,
  modelOperations,
  recordObservation,
  reportExecutionResult,
  sealConnectorSecret,
  withOrg,
} from "@levyrail/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { runReconcile } from "../src/run.js";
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
  const rows = (id: string) =>
    pgx.admin.select().from(actionObservations).where(eq(actionObservations.actionId, id));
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
  const LEFT = { exec: "UNKNOWN", v: "NOT_CHECKED", level: "self_reported" };
  const REUSED = { verdict: "mismatch", failed: "object_reused" };

  it("a refund that is there: SUCCEEDED (observed), then VERIFIED by the verify job; each tenant by itself", async () => {
    for (const k of ["A", "B"] as const) {
      const id = await lost(k, "pi_1");
      serve("pi_1", [refund("re_1", "pi_1", later())]);
      expect(await reconcile(id)).toBe("succeeded");
      expect(await state(id)).toEqual({ exec: "SUCCEEDED", v: "NOT_CHECKED", level: "observed" });
      const [row] = await rows(id);
      // The test's provider is a private host that development allows: never shown as public.
      expect(row).toMatchObject({
        orgId: ten[k].org,
        check: "connector_read",
        result: "present",
        addressClass: "dev_allowed",
        evidence: { provider: "stripe", object_id: "re_1", verdict: "pass" },
      });
      expect(JSON.stringify(row)).not.toContain("rk_test_");
      expect(await runVerify(deps(), await claim(id, "verify"))).toBe("VERIFIED");
      expect(await state(id)).toEqual({ exec: "SUCCEEDED", v: "VERIFIED", level: "verified" });
    }
  });

  it("the refund that verified one action does not settle a second, identical one", async () => {
    const id = await lost("A", "pi_1");
    serve("pi_1", [refund("re_1", "pi_1", later())]);
    expect(await reconcile(id)).toBe("retry_scheduled");
    expect(await state(id)).toEqual(LEFT);
    expect((await rows(id))[0]).toMatchObject({ result: "not_seen", evidence: REUSED });
  });

  it("two actions that lost their answer and one refund: the first read has it, before any verify", async () => {
    const [first, second] = [await lost("A", "pi_2"), await lost("A", "pi_2")];
    serve("pi_2", [refund("re_2", "pi_2", later())]);
    const jobs = [await claim(first, "reconcile"), await claim(second, "reconcile")];
    const ends = await Promise.all(jobs.map((j) => runReconcile(deps(), j)));
    expect([...ends].sort()).toEqual(["retry_scheduled", "succeeded"]);
    const states = [(await state(first))?.exec, (await state(second))?.exec];
    expect(states.sort()).toEqual(["SUCCEEDED", "UNKNOWN"]);
  });

  it("a refund that another action reported as its own, not verified yet, settles nothing here", async () => {
    const other = await proposed("B", "stripe.refund", refundOf("pi_3"));
    await reported("B", other, "succeeded", "re_3");
    const id = await lost("B", "pi_3");
    serve("pi_3", [refund("re_3", "pi_3", later())]);
    expect(await reconcile(id)).toBe("retry_scheduled");
    expect(await state(id)).toEqual(LEFT);
    expect((await rows(id))[0]?.evidence).toMatchObject(REUSED);
    expect(await runVerify(deps(), await claim(other, "verify"))).toBe("VERIFIED");
  });

  it("a report that names no object of its own (failed) stands in nobody's way", async () => {
    const other = await proposed("A", "stripe.refund", refundOf("pi_6"));
    await reported("A", other, "failed", "re_6");
    const id = await lost("A", "pi_6");
    serve("pi_6", [refund("re_6", "pi_6", later())]);
    expect(await reconcile(id)).toBe("succeeded");
  });

  it("a connector whose evidence holds more than the reported id: the reported id counts", async () => {
    // As WooCommerce (`<store>/refund/<n>`): the report holds the last part. The place here is the
    // payment, which both payloads name.
    const other = await proposed("B", "stripe.refund", refundOf("pi_7"));
    await reported("B", other, "succeeded", "7");
    // Free: another number, the same number of another store, another edit of a page (`<page>@<time>`).
    const reads = [
      "pi_7/refund/7",
      "pi_7/refund/8",
      "store_2/refund/7",
      "7@2026-12-28T10:00:00.000Z",
    ];
    const ids = await Promise.all(reads.map(() => lost("B", "pi_7")));
    const ends: unknown[] = [];
    for (const [i, id] of ids.entries()) ends.push(await seen(id, "stripe", reads[i] ?? ""));
    expect(ends).toEqual(["retry_scheduled", "succeeded", "succeeded", "succeeded"]);
    expect((await rows(ids[0] ?? ""))[0]?.evidence).toMatchObject(REUSED);
  });

  it("two reads of one object take turns: the step waits for the verifier's lock, of its org only", async () => {
    const [mine, other] = [await lost("B", "pi_8"), await lost("B", "pi_8")];
    const lock = (org: string) =>
      sql`select pg_advisory_xact_lock(hashtextextended(${`connector:${org}:stripe:re_8`}, 0))`;
    let ended = false;
    let waiting: Promise<unknown> = Promise.resolve();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(lock(ten.A.org));
      expect(await seen(other, "stripe", "re_8")).toBe("succeeded");
      await tx.execute(lock(ten.B.org));
      waiting = seen(mine, "stripe", "re_8").then((end) => {
        ended = true;
        return end;
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(ended).toBe(false);
    });
    expect(await waiting).toBe("retry_scheduled");
  });

  it("a Teams message that another action reported: its channel id holds ':' and '@' itself", async () => {
    const channel = (name: string) => `19:${name}@thread.tacv2`;
    const message = (name: string): Record<string, Json> => ({
      team_id: "11111111-1111-4111-8111-111111111111",
      channel_id: channel(name),
      body_type: "text",
      text_sha256: hex("hello"),
      sender_id: "22222222-2222-4222-8222-222222222222",
      summary: "Say hello",
    });
    const other = await proposed("B", "teams.post_message", message("one"));
    await reported("B", other, "succeeded", "1767000000000");
    const ends: unknown[] = [];
    for (const name of ["one", "two"]) {
      const id = await proposed("B", "teams.post_message", message(name));
      await reported("B", id, "unknown");
      ends.push(await seen(id, "teams", `${channel(name)}/1767000000000`));
    }
    expect(ends).toEqual(["retry_scheduled", "succeeded"]);
  });

  it("no refund, or no answer: still UNKNOWN, the read stored, the next one planned", async () => {
    const none = await lost("A", "pi_4");
    serve("pi_4", []);
    expect(await reconcile(none)).toBe("retry_scheduled");
    const down = await lost("A", "pi_5");
    expect(await reconcile(down)).toBe("retry_scheduled");
    for (const id of [none, down]) {
      expect(await state(id)).toEqual(LEFT);
      expect((await rows(id))[0]?.result).not.toBe("present");
    }
  });
});

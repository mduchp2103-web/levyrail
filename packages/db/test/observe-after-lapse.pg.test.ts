// REAL POSTGRES, F12-2 (ADR-006): once a delegated execution went UNKNOWN because its token
// expired or was revoked, an observation never makes it SUCCEEDED. Two tenants; the refusal is
// tried against the database itself, as in action-observations.pg.test.ts (whose fixture this is).
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ClaimedJob,
  type Db,
  type Observation,
  actionEvents,
  actionObservations,
  actions,
  apiKeys,
  budgets,
  claimJobs,
  costReservations,
  issueExecutionToken,
  jobs,
  modelOperations,
  recordObservation,
  reportExecutionResult,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, authorize, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
type K = "A" | "B";
const PLAN = ["http_check"];

describePg("F12-2: no SUCCEEDED by observation after a lapsed token (0188, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string; key: string }>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 4, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
        .returning();
      const [key] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: org,
          prefix: `lr_test_ol00000${k.toLowerCase()}`,
          secretHash: hex(k),
          scopes: ["actions:write"],
          agentId: t.agent,
        })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "", key: key?.id ?? "" };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  interface Started {
    k: K;
    action: string;
    tokenId: string;
    tokenHash: string;
  }
  /** A delegated action with this stored plan, approved, with its hold and token (DISPATCHING). */
  const started = async (
    k: K,
    plan: string[] | null = PLAN,
    seconds = 300,
    type = "http.request",
  ): Promise<Started> => {
    const t = ten[k];
    const name = `o${String(++n)}`;
    const action = await withOrg(app, t.org, async (tx) => {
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
          plannedChecks: plan,
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${name}`),
          expiresAt: new Date(T0.getTime() + HOUR),
        })
        .returning();
      if (a === undefined) throw new Error("no action");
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
        expiresAt: new Date(Date.now() + HOUR),
      });
      await authorize(tx, t, a);
      return a.id;
    });
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${name}`);
    await withOrg(app, t.org, (tx) =>
      issueExecutionToken(tx, {
        actionId: action,
        tokenId,
        apiKeyId: t.key,
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + seconds * 1000),
        idempotencyKey: `issue:${name}`,
      }),
    );
    return { k, action, tokenId, tokenHash };
  };
  const report = (s: Started, outcome: "succeeded" | "unknown") =>
    withOrg(app, ten[s.k].org, (tx) =>
      reportExecutionResult(tx, {
        actionId: s.action,
        tokenId: s.tokenId,
        tokenHash: s.tokenHash,
        apiKeyId: ten[s.k].key,
        outcome,
        externalActionId: null,
        cost: { state: "unknown" },
        idempotencyKey: `report:${s.action}`,
        fingerprint: hex(`body:${s.action}`),
      }),
    );
  const soon = () => new Date(Date.now() + 1_000);
  /** Claims of this run that nobody asked for yet: `claim_jobs` takes every due job of a kind. */
  const held = new Map<string, ClaimedJob>();
  const claim = async (
    actionId: string,
    kind: ClaimedJob["kind"] = "reconcile",
    at = soon(),
  ): Promise<ClaimedJob> => {
    for (const j of await claimJobs(app, at, 600, 100, [kind]))
      held.set(`${kind}:${j.actionId}`, j);
    const job = held.get(`${kind}:${actionId}`);
    held.delete(`${kind}:${actionId}`);
    if (job === undefined) throw new Error(`no ${kind} job to claim`);
    return job;
  };
  const jobsOf = (actionId: string, kind = "reconcile") =>
    pgx.admin
      .select()
      .from(jobs)
      .where(and(eq(jobs.actionId, actionId), eq(jobs.kind, kind)))
      .orderBy(jobs.runAfter);
  const rowsOf = (actionId: string) =>
    pgx.admin.select().from(actionObservations).where(eq(actionObservations.actionId, actionId));
  const state = async (actionId: string) =>
    (
      await queryRows<{ exec: string; level: string | null }>(
        pgx.admin,
        sql`select execution_status as exec, evidence_level as level from actions where id = ${actionId}`,
      )
    )[0];
  const seen = (result: Observation["result"], at = new Date()): Observation => ({
    check: "http_check",
    result,
    ...(result === "inconclusive" ? {} : { addressClass: "public" as const }),
    evidence: { url: "https://shop.example/orders/1", error: null },
    checkedAt: at,
  });
  const record = (k: K, job: ClaimedJob, o: Observation | null, now = new Date()) =>
    withOrg(app, ten[k].org, (tx) => recordObservation(tx, job, o, now));
  /** A raw row, as a caller that skips `recordObservation` would write it. */
  const row = (
    tx: Db,
    k: K,
    actionId: string,
    jobId: string,
    over: Partial<typeof actionObservations.$inferInsert> = {},
  ) =>
    tx
      .insert(actionObservations)
      .values({
        orgId: ten[k].org,
        actionId,
        jobId,
        check: "http_check",
        result: "present",
        addressClass: "public",
        evidence: {},
        checkedAt: new Date(),
        ...over,
      })
      .returning({ id: actionObservations.id });
  const succeed = (
    tx: Db,
    k: K,
    actionId: string,
    data: Record<string, unknown>,
    over: Partial<typeof actionEvents.$inferInsert> = {},
  ) =>
    tx.insert(actionEvents).values({
      orgId: ten[k].org,
      actionId,
      axis: "execution",
      fromStatus: "UNKNOWN",
      toStatus: "SUCCEEDED",
      actorKind: "system",
      source: "reconcile",
      occurredAt: new Date(),
      data,
      ...over,
    });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Delegated actions whose token lapsed unused: the expiry job's function ends them UNKNOWN. */
  const lapsed = async (how: "expired" | "revoked"): Promise<Started[]> => {
    const out = [await started("A", PLAN, 2), await started("B", PLAN, 2)];
    if (how === "revoked")
      for (const s of out)
        await pgx.admin.execute(
          sql`update execution_tokens set revoked_at = clock_timestamp() where action_id = ${s.action}`,
        );
    else await wait(2_100);
    for (const s of out) {
      await withOrg(app, ten[s.k].org, (tx) =>
        tx.execute(sql`select expire_execution_token(${s.action}::uuid)`),
      );
      expect((await state(s.action))?.exec).toBe("UNKNOWN");
    }
    return out;
  };
  const reasonOf = async (actionId: string) =>
    (
      await pgx.admin
        .select({ reason: actionEvents.reason })
        .from(actionEvents)
        .where(and(eq(actionEvents.actionId, actionId), eq(actionEvents.toStatus, "UNKNOWN")))
    ).map((e) => e.reason);

  it.each(["expired", "revoked"] as const)(
    "token %s unused: present is stored, the execution stays UNKNOWN, nothing more is queued",
    async (how) => {
      for (const s of await lapsed(how)) {
        expect(await reasonOf(s.action)).toEqual([`token_${how}`]);
        const job = await claim(s.action);
        expect(await record(s.k, job, seen("present"))).toBe("manual_check");
        expect(await state(s.action)).toEqual({ exec: "UNKNOWN", level: null });
        expect((await rowsOf(s.action)).map((r) => r.result)).toEqual(["present"]);
        expect((await jobsOf(s.action)).map((j) => j.status)).toEqual(["done"]);
        expect(await jobsOf(s.action, "verify")).toEqual([]);
      }
    },
  );

  it("token lapsed unused: not_seen keeps the backoff; the later present is stored and a person decides", async () => {
    for (const s of await lapsed("revoked")) {
      const first = await claim(s.action);
      expect(await record(s.k, first, seen("not_seen"))).toBe("retry_scheduled");
      expect((await jobsOf(s.action)).map((j) => j.status)).toEqual(["done", "queued"]);
      const next = await claim(s.action, "reconcile", new Date(Date.now() + 86_400_000));
      expect(await record(s.k, next, seen("present"))).toBe("manual_check");
      expect(await state(s.action)).toEqual({ exec: "UNKNOWN", level: null });
      expect((await rowsOf(s.action)).map((r) => r.result)).toEqual(["not_seen", "present"]);
      expect((await jobsOf(s.action)).map((j) => j.status)).toEqual(["done", "done"]);
      expect(await jobsOf(s.action, "verify")).toEqual([]);
    }
  });

  it("a late report after the lapse changes nothing", async () => {
    for (const s of await lapsed("expired")) {
      await report(s, "succeeded");
      const job = await claim(s.action);
      expect(await record(s.k, job, seen("present"))).toBe("manual_check");
      expect((await state(s.action))?.exec).toBe("UNKNOWN");
    }
  });

  it("a late report before the expiry job: the same, whatever ran first", async () => {
    for (const s of [await started("A", PLAN, 2), await started("B", PLAN, 2)]) {
      await wait(2_100);
      await report(s, "succeeded");
      expect((await state(s.action))?.exec).toBe("UNKNOWN");
      const job = await claim(s.action);
      expect(await record(s.k, job, seen("present"))).toBe("manual_check");
      expect((await state(s.action))?.exec).toBe("UNKNOWN");
    }
  });

  it.each(["expired", "revoked"] as const)(
    "the database refuses UNKNOWN → SUCCEEDED by reconcile after a token %s, even with its present row",
    async (how) => {
      for (const s of await lapsed(how)) {
        const job = await claim(s.action);
        await expectDbError(
          withOrg(app, ten[s.k].org, async (tx) => {
            const [r] = await row(tx, s.k, s.action, job.jobId);
            await succeed(tx, s.k, s.action, { observation_id: r?.id });
          }),
          /observation_without_live_report/,
        );
        expect((await state(s.action))?.exec).toBe("UNKNOWN");
      }
    },
  );

  it("control: another type still leaves UNKNOWN by observation after an expiry (ADR-006 §7.5 test 8)", async () => {
    for (const k of ["A", "B"] as const) {
      const s = await started(k, PLAN, 2, "custom.ship_order");
      await wait(2_100);
      await withOrg(app, ten[k].org, (tx) =>
        tx.execute(sql`select expire_execution_token(${s.action}::uuid)`),
      );
      const job = await claim(s.action);
      expect(await record(k, job, seen("present"))).toBe("succeeded");
      expect((await state(s.action))?.exec).toBe("SUCCEEDED");
    }
  });

  it("control: after a report `unknown`, present still makes it SUCCEEDED, for each tenant", async () => {
    for (const k of ["A", "B"] as const) {
      const s = await started(k);
      await report(s, "unknown");
      const job = await claim(s.action);
      expect(await record(k, job, seen("present"))).toBe("succeeded");
      expect(await state(s.action)).toEqual({ exec: "SUCCEEDED", level: "observed" });
    }
  });
});

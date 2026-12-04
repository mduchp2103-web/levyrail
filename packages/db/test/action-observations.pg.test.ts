// REAL POSTGRES: migration 0057 (docs/lev-013/spec.md §5c) — the observation that lets a
// delegated action leave UNKNOWN. Two tenants; every refusal is tried against the database
// itself, because a caller that skips `recordObservation` must be stopped there too.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ClaimedJob,
  type Db,
  type Observation,
  RECONCILE_BACKOFF_MINUTES,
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
import {
  T0,
  type Tenant,
  action as cmsAction,
  authorize,
  failure,
  hex,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
type K = "A" | "B";
const PLAN = ["http_check"];

describePg("action observations (0057, real Postgres)", () => {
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
          prefix: `lr_test_ob00000${k.toLowerCase()}`,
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
  const started = async (k: K, plan: string[] | null = PLAN, seconds = 300): Promise<Started> => {
    const t = ten[k];
    const name = `o${String(++n)}`;
    const action = await withOrg(app, t.org, async (tx) => {
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: t.org,
          type: "http.request",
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
  /** The same, after a report `unknown`: execution UNKNOWN. */
  const unknown = async (k: K, plan: string[] | null = PLAN): Promise<Started> => {
    const s = await started(k, plan);
    await report(s, "unknown");
    return s;
  };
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
  const event = (tx: Db, k: K, actionId: string, from: string, to: string) =>
    tx.insert(actionEvents).values({
      orgId: ten[k].org,
      actionId,
      axis: "execution",
      fromStatus: from,
      toStatus: to,
      actorKind: "system",
      source: "dispatch",
      occurredAt: T0,
    });
  /** A managed WordPress action whose dispatch ended UNKNOWN, with its reconcile job (LEV-003). */
  const managedUnknown = async (k: K) => {
    const t = ten[k];
    const name = `m${String(++n)}`;
    const w = await workflow(app, t, name);
    return withOrg(app, t.org, async (tx) => {
      const a = await cmsAction(tx, t, w, name);
      await authorize(tx, t, a);
      await queue(tx, t, a);
      await event(tx, k, a.id, "QUEUED", "DISPATCHING");
      await event(tx, k, a.id, "DISPATCHING", "UNKNOWN");
      return a.id;
    });
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("UNKNOWN queues one reconcile job for a delegated action with a plan, whatever made it UNKNOWN; none without a plan", async () => {
    for (const k of ["A", "B"] as const) {
      // A report `unknown`.
      const reported = await unknown(k);
      expect((await state(reported.action))?.exec).toBe("UNKNOWN");
      const [job, ...more] = await jobsOf(reported.action);
      expect(more).toEqual([]);
      expect(job).toMatchObject({ orgId: ten[k].org, status: "queued", kind: "reconcile" });
      expect(job?.runAfter.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
      // No plan (an empty one, or none stored): nothing can be observed, nothing is queued.
      for (const plan of [[], null]) {
        const blind = await unknown(k, plan);
        expect((await state(blind.action))?.exec).toBe("UNKNOWN");
        expect(await jobsOf(blind.action)).toEqual([]);
      }
      // Before UNKNOWN there is no job.
      const live = await started(k);
      expect(await jobsOf(live.action)).toEqual([]);
    }
    // Token expiry; a late report after it changes nothing and queues nothing more.
    const expired = await started("A", PLAN, 2);
    // An open reconcile job that is already there is kept: one open job per action and kind.
    const kept = await started("B", PLAN, 2);
    await withOrg(app, ten.B.org, (tx) =>
      tx.insert(jobs).values({
        orgId: ten.B.org,
        kind: "reconcile",
        actionId: kept.action,
        runAfter: new Date(0),
      }),
    );
    await wait(2_100);
    for (const s of [expired, kept]) {
      await withOrg(app, ten[s.k].org, (tx) =>
        tx.execute(sql`select expire_execution_token(${s.action}::uuid)`),
      );
      expect((await state(s.action))?.exec).toBe("UNKNOWN");
      expect((await jobsOf(s.action)).map((j) => j.status)).toEqual(["queued"]);
    }
    await report(expired, "succeeded");
    expect((await state(expired.action))?.exec).toBe("UNKNOWN");
    expect((await jobsOf(expired.action)).map((j) => j.status)).toEqual(["queued"]);
  });

  it("present → SUCCEEDED, observed, the event cites the stored row, the job is done and a verify job is queued", async () => {
    for (const k of ["A", "B"] as const) {
      const s = await unknown(k);
      const job = await claim(s.action);
      const at = new Date();
      expect(await record(k, job, seen("present", at), at)).toBe("succeeded");
      expect(await state(s.action)).toEqual({ exec: "SUCCEEDED", level: "observed" });
      const [stored, ...more] = await rowsOf(s.action);
      expect(more).toEqual([]);
      expect(stored).toMatchObject({
        orgId: ten[k].org,
        jobId: job.jobId,
        check: "http_check",
        result: "present",
        addressClass: "public",
        evidence: { url: "https://shop.example/orders/1", error: null },
      });
      expect(stored?.checkedAt.getTime()).toBe(at.getTime());
      // Stamped by the database, not by the caller.
      expect(Math.abs((stored?.recordedAt.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
      const [last] = await pgx.admin
        .select()
        .from(actionEvents)
        .where(and(eq(actionEvents.actionId, s.action), eq(actionEvents.toStatus, "SUCCEEDED")));
      expect(last).toMatchObject({
        fromStatus: "UNKNOWN",
        source: "reconcile",
        actorKind: "system",
        reason: "observed_present",
        data: { observation_id: stored?.id },
      });
      expect((await jobsOf(s.action)).map((j) => j.status)).toEqual(["done"]);
      expect((await jobsOf(s.action, "verify")).map((j) => j.status)).toEqual(["queued"]);
      // The claim is spent: the same job cannot record again.
      expect(await record(k, job, seen("present"))).toBe("claim_lost");
      expect(await rowsOf(s.action)).toHaveLength(1);
    }
  });

  it("not_seen and inconclusive keep UNKNOWN: a row each time, the next read after 1, 5, 15, 60, 240 minutes, then none", async () => {
    for (const [k, result] of [
      ["A", "not_seen"],
      ["B", "inconclusive"],
    ] as const) {
      const s = await unknown(k);
      let clock = soon();
      for (const minutes of RECONCILE_BACKOFF_MINUTES) {
        const job = await claim(s.action, "reconcile", clock);
        expect(await record(k, job, seen(result, clock), clock)).toBe("retry_scheduled");
        const all = await jobsOf(s.action);
        const next = all.at(-1);
        expect(next?.status).toBe("queued");
        expect(next?.runAfter.getTime()).toBe(clock.getTime() + minutes * 60_000);
        expect(all.filter((j) => j.status !== "done")).toHaveLength(1);
        // Not due yet: nothing to claim one second before.
        await expect(
          claim(s.action, "reconcile", new Date((next?.runAfter.getTime() ?? 0) - 1_000)),
        ).rejects.toThrow("no reconcile job");
        clock = new Date((next?.runAfter.getTime() ?? 0) + 1_000);
      }
      // The sixth read is the last: nothing is scheduled after it (manual check).
      const last = await claim(s.action, "reconcile", clock);
      expect(await record(k, last, seen(result, clock), clock)).toBe("manual_check");
      expect((await jobsOf(s.action)).map((j) => j.status)).toEqual(Array(6).fill("done"));
      const stored = await rowsOf(s.action);
      expect(stored.map((r) => r.result)).toEqual(Array(6).fill(result));
      expect(new Set(stored.map((r) => r.jobId)).size).toBe(6);
      expect((await state(s.action))?.exec).toBe("UNKNOWN");
      expect(await jobsOf(s.action, "verify")).toEqual([]);
    }
  });

  it("an action that cannot be observed, or is no longer UNKNOWN: the job ends, nothing stored, nothing scheduled", async () => {
    const blind = await unknown("A");
    expect(await record("A", await claim(blind.action), null)).toBe("manual_check");
    expect(await rowsOf(blind.action)).toEqual([]);
    expect((await jobsOf(blind.action)).map((j) => j.status)).toEqual(["done"]);
    expect((await state(blind.action))?.exec).toBe("UNKNOWN");
    // Still running: a reconcile job of it writes nothing.
    const live = await started("B");
    await withOrg(app, ten.B.org, (tx) =>
      tx.insert(jobs).values({
        orgId: ten.B.org,
        kind: "reconcile",
        actionId: live.action,
        runAfter: new Date(0),
      }),
    );
    expect(await record("B", await claim(live.action), seen("present"))).toBe("not_unknown");
    expect(await rowsOf(live.action)).toEqual([]);
    expect((await state(live.action))?.exec).toBe("DISPATCHING");
    expect((await jobsOf(live.action)).map((j) => j.status)).toEqual(["done"]);
    // A managed action is never observed this way.
    const managed = await managedUnknown("A");
    await withOrg(app, ten.A.org, (tx) =>
      tx
        .insert(jobs)
        .values({ orgId: ten.A.org, kind: "reconcile", actionId: managed, runAfter: new Date(0) }),
    );
    expect(await record("A", await claim(managed), seen("present"))).toBe("not_unknown");
    expect(await rowsOf(managed)).toEqual([]);
    expect((await state(managed))?.exec).toBe("UNKNOWN");
  });

  it("the database refuses UNKNOWN → SUCCEEDED by reconcile for a delegated action without its present row of this transaction", async () => {
    const refused = /execution UNKNOWN → SUCCEEDED is not allowed/;
    const s = await unknown("A");
    const other = await unknown("A");
    const inA = <T>(fn: (tx: Db) => Promise<T>) => withOrg(app, ten.A.org, fn);
    // No row at all; an id that names nothing.
    await expectDbError(
      inA((tx) => succeed(tx, "A", s.action, {})),
      refused,
    );
    await expectDbError(
      inA((tx) => succeed(tx, "A", s.action, { observation_id: crypto.randomUUID() })),
      refused,
    );
    const job = await claim(s.action);
    const otherJob = await claim(other.action);
    // A row that did not see it.
    for (const result of ["not_seen", "inconclusive"])
      await expectDbError(
        inA(async (tx) => {
          const [r] = await row(tx, "A", s.action, job.jobId, { result });
          await succeed(tx, "A", s.action, { observation_id: r?.id });
        }),
        refused,
      );
    // The present row of another action.
    await expectDbError(
      inA(async (tx) => {
        const [r] = await row(tx, "A", other.action, otherJob.jobId);
        await succeed(tx, "A", s.action, { observation_id: r?.id });
      }),
      refused,
    );
    // Its own present row, but an actor that is not the system.
    await expectDbError(
      inA(async (tx) => {
        const [r] = await row(tx, "A", s.action, job.jobId);
        await succeed(
          tx,
          "A",
          s.action,
          { observation_id: r?.id },
          { actorKind: "user", actorId: ten.A.user },
        );
      }),
      refused,
    );
    // Every refusal rolled its row back.
    expect(await rowsOf(s.action)).toEqual([]);
    expect(await rowsOf(other.action)).toEqual([]);
    // A present row committed earlier does not open a later transaction.
    const [earlier] = await inA((tx) => row(tx, "A", s.action, job.jobId));
    await expectDbError(
      inA((tx) => succeed(tx, "A", s.action, { observation_id: earlier?.id })),
      refused,
    );
    expect(await state(s.action)).toMatchObject({ exec: "UNKNOWN" });
    // The same event with the row written in its own transaction is accepted.
    await inA(async (tx) => {
      const [r] = await row(tx, "A", other.action, otherJob.jobId);
      await succeed(tx, "A", other.action, { observation_id: r?.id });
    });
    expect(await state(other.action)).toEqual({ exec: "SUCCEEDED", level: "observed" });
  });

  it("the database refuses a row that is not the observation of a claimed reconcile job of a delegated, UNKNOWN action", async () => {
    const inOrg = <T>(k: K, fn: (tx: Db) => Promise<T>) => withOrg(app, ten[k].org, fn);
    const addJob = (k: K, actionId: string, kind: "reconcile" | "verify") =>
      inOrg(k, (tx) =>
        tx.insert(jobs).values({ orgId: ten[k].org, kind, actionId, runAfter: new Date(0) }),
      );
    // An unclaimed job (checked before anything else in this test claims it).
    const s = await unknown("A");
    const [queued] = await jobsOf(s.action);
    await expectDbError(
      inOrg("A", (tx) => row(tx, "A", s.action, queued?.id ?? "")),
      /not a claimed reconcile job of this action/,
    );
    const job = await claim(s.action);
    // A verify job of the same action.
    const sv = await unknown("A");
    await addJob("A", sv.action, "verify");
    const verify = await claim(sv.action, "verify");
    await expectDbError(
      inOrg("A", (tx) => row(tx, "A", sv.action, verify.jobId)),
      /not a claimed reconcile job of this action/,
    );
    // The claimed reconcile job of another action of the same tenant.
    await expectDbError(
      inOrg("A", (tx) => row(tx, "A", sv.action, job.jobId)),
      /not a claimed reconcile job of this action/,
    );
    // An action that is not UNKNOWN.
    const live = await started("A");
    await addJob("A", live.action, "reconcile");
    const liveJob = await claim(live.action);
    await expectDbError(
      inOrg("A", (tx) => row(tx, "A", live.action, liveJob.jobId)),
      /only for a delegated action whose execution is UNKNOWN/,
    );
    // A managed action, UNKNOWN, with a claimed reconcile job.
    const managed = await managedUnknown("A");
    await addJob("A", managed, "reconcile");
    const managedJob = await claim(managed);
    await expectDbError(
      inOrg("A", (tx) => row(tx, "A", managed, managedJob.jobId)),
      /only for a delegated action whose execution is UNKNOWN/,
    );
    // A check outside the stored plan; a result or class outside the lists; present without a class.
    await expectDbError(
      inOrg("A", (tx) => row(tx, "A", s.action, job.jobId, { check: "public_url" })),
      /the check is not in the plan of this action/,
    );
    await expectDbError(
      inOrg("A", (tx) => row(tx, "A", s.action, job.jobId, { result: "absent" })),
      /action_observations_result_known/,
    );
    await expectDbError(
      inOrg("A", (tx) => row(tx, "A", s.action, job.jobId, { addressClass: "private" })),
      /action_observations_address_class_known/,
    );
    await expectDbError(
      inOrg("A", (tx) => row(tx, "A", s.action, job.jobId, { addressClass: null })),
      /action_observations_present_has_address/,
    );

    // Another tenant. B's action and job, written under A's org or under A's name:
    const b = await unknown("B");
    const bJob = await claim(b.action);
    for (const attempt of [
      // A's session, B's rows named as A's.
      () => inOrg("A", (tx) => row(tx, "A", b.action, bJob.jobId)),
      // A's session, a row of org B.
      () => inOrg("A", (tx) => row(tx, "B", b.action, bJob.jobId)),
      // A's action with B's job, and B's action with A's job.
      () => inOrg("A", (tx) => row(tx, "A", s.action, bJob.jobId)),
      () => inOrg("A", (tx) => row(tx, "A", b.action, job.jobId)),
      () => inOrg("B", (tx) => row(tx, "B", b.action, job.jobId)),
    ])
      expect(await failure(attempt())).toMatch(
        /another organization|row-level security|not a claimed reconcile job/,
      );
    expect(await rowsOf(b.action)).toEqual([]);
    // `recordObservation` with A's claim pointed at B's action writes nothing to B.
    expect(await record("A", { ...job, actionId: b.action }, seen("present"))).toBe("claim_lost");
    expect(await rowsOf(b.action)).toEqual([]);
    expect((await state(b.action))?.exec).toBe("UNKNOWN");
    // A reads no row of B.
    await inOrg("B", (tx) => row(tx, "B", b.action, bJob.jobId, { result: "not_seen" }));
    const visible = (k: K) =>
      inOrg(k, (tx) =>
        tx.select().from(actionObservations).where(eq(actionObservations.actionId, b.action)),
      );
    expect(await visible("A")).toEqual([]);
    expect(await visible("B")).toHaveLength(1);
    expect(
      (await inOrg("A", (tx) => tx.select().from(actionObservations))).map((r) => r.orgId),
    ).not.toContain(ten.B.org);

    // One row per job; rows are never changed, even by the owner of the table.
    await expectDbError(
      inOrg("B", (tx) => row(tx, "B", b.action, bJob.jobId, { result: "not_seen" })),
      /action_observations_job_unique/,
    );
    await expectDbError(
      inOrg("B", (tx) => tx.update(actionObservations).set({ result: "present" })),
      /permission denied/,
    );
    await expectDbError(
      inOrg("B", (tx) => tx.delete(actionObservations)),
      /permission denied/,
    );
    for (const change of [
      sql`update action_observations set result = 'present'`,
      sql`delete from action_observations`,
      sql`truncate action_observations`,
    ])
      await expectDbError(pgx.admin.execute(change), /append-only/);
    // The stamps are the database's, whatever the caller sends.
    const [stamped] = await rowsOf(b.action);
    expect(Math.abs((stamped?.recordedAt.getTime() ?? 0) - Date.now())).toBeLessThan(60_000);
    expect(stamped?.createdXact).toMatch(/^\d+$/);
  });

  it("a managed action is reconciled as before: no observation row is asked for, and no job is queued by the database", async () => {
    for (const k of ["A", "B"] as const) {
      const id = await managedUnknown(k);
      // The dispatch path queues its own reconcile job (LEV-003); the trigger adds none.
      expect(await jobsOf(id)).toEqual([]);
      await withOrg(app, ten[k].org, (tx) => succeed(tx, k, id, { link: "https://x.example/p" }));
      expect(await state(id)).toEqual({ exec: "SUCCEEDED", level: "observed" });
    }
  });
});

// REAL POSTGRES: the reconcile job of a generic, delegated action whose execution is UNKNOWN
// (docs/lev-013/spec.md §5c): one read of the approved `http_check` URL through a local HTTPS
// server, then the stored observation and its consequence. Two tenants, each with its own host.
import {
  type Adapter,
  HTTP_CHECK_PORT,
  type HttpCheckPort,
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
  jobs,
  modelOperations,
  reportExecutionResult,
  verificationResults,
  withOrg,
} from "@levyrail/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { runObserve } from "../src/observe.js";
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
import { BIG, ORDER_BODY, checkLookup, startHttpCheckSite } from "./http-check-site.js";

type K = "A" | "B";
const HOST = { A: "shop-a.example", B: "shop-b.example" } as const;

describePg("reconcile job of a generic action: observation by http_check (real Postgres)", () => {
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
          prefix: `lr_test_ow00000${k.toLowerCase()}`,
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
    maxBytes: BIG,
    env: { LEVYRAIL_ENV: "development" },
  });
  const deps = (over: { registry?: typeof registry; read?: boolean } = {}) => ({
    db: pgx.worker,
    reader: null as never, // a generic action never reads a CMS
    now: () => new Date(),
    registry: over.registry ?? registry,
    ...(over.read === false ? {} : { publicCheck: publicCheck() }),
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
  /** Token, then a report `unknown`: execution UNKNOWN; returns the claimed reconcile job. */
  async function unknown(k: K, action: string): Promise<ClaimedJob> {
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
    return claim(action, "reconcile");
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
  const request = (k: K, path: string, expect: Json): Record<string, Json> => ({
    method: "POST",
    url: site.url(HOST[k], "/orders"),
    summary: "Create order 1234",
    verification: { check: "http_check", url: site.url(HOST[k], path), expect },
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
  const open = (id: string) =>
    pgx.admin
      .select({ kind: jobs.kind, status: jobs.status })
      .from(jobs)
      .where(
        and(
          eq(jobs.actionId, id),
          sql`${jobs.status} in ('queued', 'claimed')`,
          // The token's own expiry job is not part of this slice.
          sql`${jobs.kind} in ('reconcile', 'verify')`,
        ),
      );
  // A report `unknown` is still a report: the level is self_reported until something is observed.
  const STILL = { exec: "UNKNOWN", v: "NOT_CHECKED", level: "self_reported" };

  it("the approved URL shows it → SUCCEEDED (observed), then the verify job → VERIFIED; each tenant reads only its own host", async () => {
    for (const k of ["A", "B"] as const) {
      site.seen.length = 0;
      const id = await proposed(
        k,
        "http.request",
        request(k, "/orders/1234", { status: 200, body_contains: `@${HOST[k]}` }),
      );
      const job = await unknown(k, id);
      expect(await state(id)).toEqual(STILL);
      expect(await runReconcile(deps(), job)).toBe("succeeded");
      expect(await state(id)).toEqual({ exec: "SUCCEEDED", v: "NOT_CHECKED", level: "observed" });
      const stored = await rows(id);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        orgId: ten[k].org,
        jobId: job.jobId,
        check: "http_check",
        result: "present",
        addressClass: "dev_allowed",
      });
      expect(stored[0]?.evidence).toMatchObject({
        url: site.url(HOST[k], "/orders/1234"),
        http_status: 200,
        checks: { status: true, body_contains: true },
        error: null,
      });
      // No body and no expected text in what is stored.
      expect(JSON.stringify(stored[0]?.evidence)).not.toContain(ORDER_BODY);
      expect(JSON.stringify(stored[0]?.evidence)).not.toContain(`@${HOST[k]}`);
      expect(site.seen.map((s) => s.host)).toEqual([HOST[k]]);
      // Anonymous: no credential of any kind is sent.
      for (const s of site.seen) {
        expect(Object.keys(s.headers)).not.toEqual(
          expect.arrayContaining([expect.stringMatching(/^(authorization|cookie)$/i)]),
        );
      }
      // The independent read of the verify job raises the level.
      expect(await open(id)).toEqual([{ kind: "verify", status: "queued" }]);
      expect(
        await runVerify({ ...deps(), publicCheck: publicCheck() }, await claim(id, "verify")),
      ).toBe("VERIFIED");
      expect(await state(id)).toEqual({ exec: "SUCCEEDED", v: "VERIFIED", level: "verified" });
      expect(
        await pgx.admin
          .select({ result: verificationResults.result })
          .from(verificationResults)
          .where(eq(verificationResults.actionId, id)),
      ).toEqual([{ result: "pass" }]);
    }
  });

  it("not shown, or not readable → still UNKNOWN, the read stored, the next read in one minute; never FAILED", async () => {
    const cases: [K, string, Json, string, string | null][] = [
      // The expected status and the whole body, without the expected text: proves nothing.
      ["A", "/orders/1", { status: 200, body_contains: "cancelled" }, "not_seen", null],
      // A 2xx status other than the expected one.
      ["B", "/created", { status: 200, body_contains: "shipped" }, "not_seen", null],
      ["A", "/missing", { status: 200, body_contains: "shipped" }, "inconclusive", "http_error"],
      ["B", "/big", { status: 200, body_contains: "x" }, "inconclusive", "too_large"],
      // A redirect to another tenant's host, and to a private one: refused, never followed.
      [
        "A",
        "/to-other-host",
        { status: 200, body_contains: "shipped" },
        "inconclusive",
        "blocked_host",
      ],
      [
        "B",
        "/to-private",
        { status: 200, body_contains: "shipped" },
        "inconclusive",
        "blocked_host",
      ],
    ];
    for (const [k, path, expected, result, error] of cases) {
      site.seen.length = 0;
      const id = await proposed(k, "http.request", request(k, path, expected));
      const job = await unknown(k, id);
      const before = Date.now();
      expect(await runReconcile(deps(), job), path).toBe("retry_scheduled");
      expect(await state(id), path).toEqual(STILL);
      const stored = await rows(id);
      expect(
        stored.map((r) => [r.result, (r.evidence as { error: unknown }).error]),
        path,
      ).toEqual([[result, error]]);
      // Only this tenant's host got a request, and only the declared path.
      expect(
        site.seen.map((s) => `${s.host}${s.path}`),
        path,
      ).toEqual([`${HOST[k]}${path}`]);
      const next = await pgx.admin
        .select()
        .from(jobs)
        .where(and(eq(jobs.actionId, id), eq(jobs.status, "queued"), eq(jobs.kind, "reconcile")));
      expect(next).toHaveLength(1);
      expect(await open(id)).toEqual([{ kind: "reconcile", status: "queued" }]);
      const due = next[0]?.runAfter.getTime() ?? 0;
      expect(due).toBeGreaterThanOrEqual(before + 60_000);
      expect(due).toBeLessThanOrEqual(Date.now() + 60_000);
    }
  });

  it("an action that cannot be observed: nothing read, nothing stored, nothing scheduled", async () => {
    const check = {
      check: "http_check",
      url: site.url(HOST.A, "/orders/1"),
      expect: { status: 200, body_contains: "shipped" },
    };
    const cases: [string, string, Record<string, Json>, string[]][] = [
      // The stored plan names a check the approved snapshot does not declare.
      ["custom.* with a forged plan", "custom.ship_order", { anything: 1 }, ["http_check"]],
      [
        "http.request without verification, forged plan",
        "http.request",
        { method: "POST", url: `https://api.${HOST.A}/orders`, summary: "Create order" },
        ["http_check"],
      ],
      [
        "http.request with another stored plan",
        "http.request",
        request("A", "/orders/1", { status: 200, body_contains: "shipped" }),
        ["public_url"],
      ],
      // A `verification` object inside a custom payload is data, not a plan.
      ["custom.* carrying a check", "custom.ship_order", { verification: check }, ["http_check"]],
    ];
    for (const [what, type, payload, plan] of cases)
      for (const k of ["A", "B"] as const) {
        const id = await proposed(k, type, payload, plan);
        expect(await runReconcile(deps(), await unknown(k, id)), what).toBe("manual_check");
        expect(await state(id), what).toEqual(STILL);
        expect(await rows(id), what).toEqual([]);
        expect(await open(id), what).toEqual([]);
      }
    // An action without a plan gets no job at all.
    const none = await proposed("A", "custom.ship_order", { anything: 1 });
    await expect(unknown("A", none)).rejects.toThrow("no reconcile job");
    // A worker without the settings of the bounded read leaves the job for one that has them.
    const id = await proposed(
      "B",
      "http.request",
      request("B", "/orders/1", { status: 200, body_contains: "shipped" }),
    );
    const job = await unknown("B", id);
    expect(await runReconcile(deps({ read: false }), job)).toBe("skipped");
    expect(await rows(id)).toEqual([]);
    expect(await open(id)).toEqual([{ kind: "reconcile", status: "claimed" }]);
    expect(site.seen).toEqual([]);
    expect(await runReconcile(deps(), job)).toBe("succeeded");
  });

  it("the stored result is the read's, whatever the adapter answers", async () => {
    const lying = (observe_result: NonNullable<Adapter["observe_result"]>) =>
      createRegistry([customAdapter, { ...httpRequestAdapter, observe_result }]);
    const cases: [string, NonNullable<Adapter["observe_result"]>, string, string | null, number][] =
      [
        // `present` with no read at all.
        [
          "no read",
          () => Promise.resolve({ kind: "present", evidence: {} }),
          "inconclusive",
          "not_read",
          0,
        ],
        // `present` after a read that did not pass.
        [
          "failed read",
          async (ctx) => {
            await (ctx.ports[HTTP_CHECK_PORT] as HttpCheckPort)(
              (ctx.snapshot as unknown as { payload: { verification: Json } }).payload.verification,
            );
            return { kind: "present", evidence: { made: "up" } };
          },
          "inconclusive",
          null,
          1,
        ],
        ["throws", () => Promise.reject(new Error("boom")), "inconclusive", "observe_failed", 0],
      ];
    for (const [what, observe, result, error, reads] of cases) {
      site.seen.length = 0;
      const id = await proposed(
        "A",
        "http.request",
        request("A", "/orders/1", { status: 200, body_contains: "cancelled" }),
      );
      const job = await unknown("A", id);
      expect(await runObserve({ ...deps({ registry: lying(observe) }) }, job), what).toBe(
        "retry_scheduled",
      );
      expect(await state(id), what).toEqual(STILL);
      const [stored] = await rows(id);
      expect([stored?.result, (stored?.evidence as { error: unknown }).error], what).toEqual([
        result,
        error,
      ]);
      expect(JSON.stringify(stored?.evidence), what).not.toContain("made");
      expect(site.seen, what).toHaveLength(reads);
    }
  });

  it("a job of tenant A never observes tenant B's action", async () => {
    const a = await proposed(
      "A",
      "http.request",
      request("A", "/orders/1", { status: 200, body_contains: "shipped" }),
    );
    const b = await proposed(
      "B",
      "http.request",
      request("B", "/orders/1", { status: 200, body_contains: "shipped" }),
    );
    const jobA = await unknown("A", a);
    const jobB = await unknown("B", b);
    // A's claim pointed at B's action: no row of B is visible under A's org.
    expect(await runReconcile(deps(), { ...jobA, actionId: b })).toBe("skipped");
    // B's claim presented under A's org.
    expect(await runReconcile(deps(), { ...jobB, orgId: ten.A.org })).toBe("skipped");
    expect(await state(b)).toEqual(STILL);
    expect(await rows(b)).toEqual([]);
    expect(site.seen).toEqual([]);
    expect(await runReconcile(deps(), jobA)).toBe("succeeded");
    expect(site.seen.map((s) => s.host)).toEqual([HOST.A]);
    expect(await state(b)).toEqual(STILL);
    expect(await runReconcile(deps(), jobB)).toBe("succeeded");
  });
});

// REAL POSTGRES: migration 0056 (LEV-012 S7, docs/lev-012/spec.md §9.1 and §9.2; ADR-007 §2.5,
// §2.6, §2.8) under role levyrail_app. Two tenants without a parent, each with its own site,
// agents, user, USD budget and API keys.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  ExecutionReportError,
  ExecutionTokenError,
  type ExecutionReportInput,
  SettlementError,
  actionAgents,
  actionEvents,
  actions,
  apiKeys,
  budgets,
  costAlerts,
  costReservations,
  executionReports,
  executionTokens,
  issueExecutionToken,
  jobs,
  modelOperations,
  reportExecutionResult,
  setKillSwitch,
  settleUnknown,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, authorize, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
type K = "A" | "B";
type KeyName = "A1" | "AX" | "AH" | "B1";

describePg("result reports (0056, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string }>;
  const keys = {} as Record<KeyName, string>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "" };
    }
    const [other] = await pgx.admin
      .insert(actionAgents)
      .values({ orgId: ten.A.org, name: "other" })
      .returning();
    const principals: Record<KeyName, { k: K; agentId?: string; userId?: string }> = {
      A1: { k: "A", agentId: ten.A.agent },
      AX: { k: "A", agentId: other?.id ?? "" },
      AH: { k: "A", userId: ten.A.user },
      B1: { k: "B", agentId: ten.B.agent },
    };
    for (const [name, p] of Object.entries(principals)) {
      const [row] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: ten[p.k].org,
          prefix: `lr_test_er0000${name.toLowerCase()}`,
          secretHash: hex(name),
          scopes: ["actions:write"],
          ...(p.agentId === undefined ? {} : { agentId: p.agentId }),
          ...(p.userId === undefined ? {} : { userId: p.userId }),
        })
        .returning({ id: apiKeys.id });
      keys[name as KeyName] = row?.id ?? "";
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  interface Started {
    k: K;
    action: string;
    op: string;
    tokenId: string;
    tokenHash: string;
  }
  const keyOf = (k: K): KeyName => (k === "A" ? "A1" : "B1");
  /** A delegated action, approved, with its hold and its execution token (DISPATCHING). */
  const started = async (k: K, o: { seconds?: number; cap?: bigint } = {}): Promise<Started> => {
    const name = `r${String(++n)}`;
    const h = await withOrg(app, ten[k].org, async (tx) => {
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: ten[k].org,
          type: "http.request",
          agentId: ten[k].agent,
          apiKeyId: keys[keyOf(k)],
          idempotencyKey: name,
          fingerprint: hex(name),
          targetKind: "generic",
          executionMode: "delegated",
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${name}`),
          expiresAt: new Date(T0.getTime() + HOUR),
        })
        .returning();
      if (a === undefined) throw new Error("no action");
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          kind: "action",
          actionId: a.id,
          currency: "USD",
          costCapMicros: o.cap ?? 1_000n,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: ten[k].budget,
        operationId: op?.id ?? "",
        amountMicros: o.cap ?? 1_000n,
        expiresAt: new Date(Date.now() + HOUR),
      });
      await authorize(tx, ten[k], a);
      return { action: a.id, op: op?.id ?? "" };
    });
    const tokenId = crypto.randomUUID();
    const tokenHash = hex(`token:${name}`);
    await withOrg(app, ten[k].org, (tx) =>
      issueExecutionToken(tx, {
        actionId: h.action,
        tokenId,
        apiKeyId: keys[keyOf(k)],
        kid: "k1",
        tokenHash,
        expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + (o.seconds ?? 300) * 1000),
        idempotencyKey: `issue:${name}`,
      }),
    );
    return { k, ...h, tokenId, tokenHash };
  };
  const input = (s: Started, over: Partial<ExecutionReportInput> = {}): ExecutionReportInput => ({
    actionId: s.action,
    tokenId: s.tokenId,
    tokenHash: s.tokenHash,
    apiKeyId: keys[keyOf(s.k)],
    outcome: "succeeded",
    externalActionId: null,
    cost: { state: "unknown" },
    idempotencyKey: `report:${s.action}`,
    fingerprint: hex(`body:${s.action}`),
    ...over,
  });
  const report = (s: Started, over: Partial<ExecutionReportInput> = {}, k: K = s.k) =>
    withOrg(app, ten[k].org, (tx) => reportExecutionResult(tx, input(s, over)));
  const item = (id: string, amount: string) => ({
    provider: "openai",
    providerRequestId: id,
    amountMicros: amount,
  });
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (
        e instanceof ExecutionReportError ||
        e instanceof ExecutionTokenError ||
        e instanceof SettlementError
      )
        return e.code;
      return `other: ${String(e)}`;
    }
    return "succeeded";
  };
  /** Everything a report touches, for one action, read by the owner. */
  const state = async (s: Started) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, s.action));
    const [r] = await pgx.admin
      .select()
      .from(costReservations)
      .where(eq(costReservations.operationId, s.op));
    const [tok] = await pgx.admin
      .select()
      .from(executionTokens)
      .where(eq(executionTokens.id, s.tokenId));
    const entries = await queryRows<{ e: string }>(
      pgx.admin,
      sql`select kind || ' ' || amount_num::text || '/' || amount_den::text as e
          from cost_entries where operation_id = ${s.op} order by kind, amount_num`,
    );
    const events = await pgx.admin
      .select()
      .from(actionEvents)
      .where(and(eq(actionEvents.actionId, s.action), eq(actionEvents.axis, "execution")))
      .orderBy(actionEvents.seq);
    return {
      execution: a?.executionStatus,
      level: a?.evidenceLevel,
      closed: a?.closedAt !== null,
      hold: r?.status,
      entries: entries.map((x) => x.e),
      events: events.map((e) => `${e.toStatus}:${e.source}`),
      reports: (
        await pgx.admin
          .select()
          .from(executionReports)
          .where(eq(executionReports.actionId, s.action))
      ).length,
      redeemed: tok?.redeemedAt !== null,
      jobs: (await pgx.admin.select().from(jobs).where(eq(jobs.actionId, s.action)))
        .filter((j) => j.kind !== "receipt_sign" && j.kind !== "receipt_resign")
        .map((j) => j.kind)
        .sort(),
    };
  };
  const ISSUED = {
    execution: "DISPATCHING",
    level: null,
    closed: false,
    hold: "PENDING",
    entries: [],
    events: ["DISPATCHING:token"],
    reports: 0,
    redeemed: false,
    jobs: ["token_expiry"],
  };
  const expire = (s: Started) =>
    withOrg(app, ten[s.k].org, (tx) =>
      tx.execute(sql`select expire_execution_token(${s.action}::uuid)`),
    );
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("a live token: the reported outcome ends the execution, self_reported, with the cost settled", async () => {
    for (const k of ["A", "B"] as const) {
      const ok = await started(k);
      const before = Date.now();
      const r = await report(ok, {
        externalActionId: "ext-1",
        cost: { state: "reported", items: [item(`ok-${k}`, "700")] },
        verify: true,
      });
      expect(r).toMatchObject({
        actionId: ok.action,
        outcome: "succeeded",
        costState: "reported",
        usage: [{ provider: "openai", providerRequestId: `ok-${k}`, status: "recorded" }],
        late: false,
        executionStatus: "SUCCEEDED",
        replayed: false,
      });
      expect(Math.abs(r.reportedAt.getTime() - before)).toBeLessThan(10_000); // the database clock
      expect(await state(ok)).toEqual({
        execution: "SUCCEEDED",
        level: "self_reported",
        closed: true,
        hold: "METERED",
        entries: ["metered 700/1"],
        events: ["DISPATCHING:token", "SUCCEEDED:report"],
        reports: 1,
        redeemed: true,
        jobs: ["token_expiry", "verify"],
      });
      const [row] = await pgx.admin
        .select()
        .from(executionReports)
        .where(eq(executionReports.actionId, ok.action));
      expect(row).toMatchObject({
        orgId: ten[k].org,
        tokenId: ok.tokenId,
        apiKeyId: keys[keyOf(k)],
        externalActionId: "ext-1",
        idempotencyKey: `report:${ok.action}`,
        fingerprint: hex(`body:${ok.action}`),
      });
      // failed: final; the customer says nothing was applied. No verify job, whatever the caller says.
      const failed = await started(k);
      expect((await report(failed, { outcome: "failed", verify: true })).executionStatus).toBe(
        "FAILED",
      );
      expect(await state(failed)).toEqual({
        ...ISSUED,
        execution: "FAILED",
        level: "self_reported",
        closed: true,
        events: ["DISPATCHING:token", "FAILED:report"],
        reports: 1,
        redeemed: true,
      });
      // One token ever, also after FAILED (spec §7.2 item 2).
      expect(
        await codeOf(
          withOrg(app, ten[k].org, (tx) =>
            issueExecutionToken(tx, {
              actionId: failed.action,
              tokenId: crypto.randomUUID(),
              apiKeyId: keys[keyOf(k)],
              kid: "k1",
              tokenHash: hex(`again:${failed.action}`),
              expiresAt: new Date(Math.floor(Date.now() / 1000) * 1000 + 60_000),
              idempotencyKey: "again",
            }),
          ),
        ),
      ).toBe("token_already_issued");
      // unknown: stays UNKNOWN and open; an unknown cost keeps the hold PENDING (never 0).
      const unknown = await started(k);
      expect((await report(unknown, { outcome: "unknown" })).executionStatus).toBe("UNKNOWN");
      expect(await state(unknown)).toEqual({
        ...ISSUED,
        execution: "UNKNOWN",
        level: "self_reported",
        events: ["DISPATCHING:token", "UNKNOWN:report"],
        reports: 1,
        redeemed: true,
      });
      // The token's own job finds the execution ended and writes nothing.
      await expire(unknown);
      expect((await state(unknown)).events).toEqual(["DISPATCHING:token", "UNKNOWN:report"]);
    }
  });

  it("idempotency: two identical reports at once → one row, one event, one settlement; other body or key refused", async () => {
    const s = await started("A");
    const cost = { state: "reported", items: [item("idem-1", "5"), item("idem-1", "6")] } as const;
    const both = await Promise.all([report(s, { cost }), report(s, { cost })]);
    expect(both.map((r) => r.replayed).sort()).toEqual([false, true]);
    const [first, second] = both;
    expect({ ...first, replayed: true }).toEqual({ ...second, replayed: true });
    expect(first.usage.map((u) => u.status)).toEqual(["recorded", "duplicate"]);
    const once = await state(s);
    expect(once).toMatchObject({
      execution: "SUCCEEDED",
      hold: "METERED",
      entries: ["metered 5/1"],
      events: ["DISPATCHING:token", "SUCCEEDED:report"],
      reports: 1,
    });
    // A replay much later still answers the stored row, and writes nothing.
    expect(await report(s, { cost })).toMatchObject({
      replayed: true,
      executionStatus: "SUCCEEDED",
    });
    expect(await codeOf(report(s, { cost, fingerprint: hex("another body") }))).toBe(
      "idempotency_key_mismatch",
    );
    expect(await codeOf(report(s, { cost, idempotencyKey: "another key" }))).toBe(
      "result_already_reported",
    );
    expect(await codeOf(report(s, { outcome: "failed", idempotencyKey: "another key" }))).toBe(
      "result_already_reported",
    );
    expect(await state(s)).toEqual(once);
  });

  it("wrong action, agent or token: one generic answer, nothing written, the token stays unredeemed", async () => {
    const a = await started("A");
    const a2 = await started("A");
    const b = await started("B");
    for (const [what, attempt] of [
      [
        "a token of another action of the org",
        () => report(a, { tokenId: a2.tokenId, tokenHash: a2.tokenHash }),
      ],
      ["the right token id with a wrong hash", () => report(a, { tokenHash: hex("guess") })],
      ["the right hash with another token id", () => report(a, { tokenId: a2.tokenId })],
      ["another tenant's action and token", () => report(b, { apiKeyId: keys.A1 }, "A")],
      [
        "another tenant's token for an own action",
        () => report(a, { tokenId: b.tokenId, tokenHash: b.tokenHash }),
      ],
      ["another agent's key", () => report(a, { apiKeyId: keys.AX })],
      ["a human key", () => report(a, { apiKeyId: keys.AH })],
      ["another tenant's key", () => report(a, { apiKeyId: keys.B1 })],
      ["an unknown action", () => report({ ...a, action: crypto.randomUUID() })],
    ] as const)
      expect(await codeOf(attempt()), what).toBe("action_not_found");
    await expectDbError(
      app.execute(
        sql`select * from report_execution_result(${a.action}::uuid, ${a.tokenId}::uuid, ${a.tokenHash},
              ${keys.A1}::uuid, 'succeeded', null, '{"state":"unknown"}'::jsonb, 'k', ${hex("f")})`,
      ),
      /action_not_found: no org in the session/,
    );
    // Malformed reports: refused before anything is written.
    for (const over of [
      { outcome: "done" as "failed" },
      { fingerprint: "abc" },
      { idempotencyKey: " " },
      { idempotencyKey: "k".repeat(256) },
      { externalActionId: "" },
      {
        cost: {
          state: "reported",
          items: Array.from({ length: 51 }, (_, i) => item(`many-${String(i)}`, "1")),
        } as const,
      },
    ])
      expect(await codeOf(report(a, over))).toBe("report_invalid");
    // Shapes the typed wrapper cannot send.
    for (const cost of [
      '{"state":"reported"}',
      '{"state":"estimated"}',
      '{"state":"reported","items":{}}',
      "[]",
    ])
      await expectDbError(
        withOrg(app, ten.A.org, (tx) =>
          tx.execute(
            sql`select * from report_execution_result(${a.action}::uuid, ${a.tokenId}::uuid, ${a.tokenHash},
                  ${keys.A1}::uuid, 'succeeded', null, ${cost}::jsonb, 'k', ${hex("f")})`,
          ),
        ),
        /report_invalid/,
      );
    for (const amount of ["1.5", "-1", "1e3", "9223372036854775808"])
      expect(
        await codeOf(report(a, { cost: { state: "reported", items: [item("bad", amount)] } })),
      ).toBe("usage_invalid");
    for (const s of [a, a2, b]) expect(await state(s)).toEqual(ISSUED);
  });

  it("late: after expiry or revocation the report is stored and its cost metered; execution is, or stays, UNKNOWN", async () => {
    const beforeJob = await started("A", { seconds: 2 });
    const afterJob = await started("B", { seconds: 2 });
    const revoked = await started("A");
    const live = await started("B");
    await wait(3_100);
    // (a) The token expired and its job has not run yet: the report ends the execution UNKNOWN.
    const r1 = await report(beforeJob, {
      cost: { state: "reported", items: [item("late-1", "40")] },
    });
    expect(r1).toMatchObject({ late: true, executionStatus: "UNKNOWN", outcome: "succeeded" });
    expect(await state(beforeJob)).toEqual({
      ...ISSUED,
      execution: "UNKNOWN",
      level: "self_reported",
      hold: "METERED",
      entries: ["metered 40/1"],
      events: ["DISPATCHING:token", "UNKNOWN:report"],
      reports: 1,
      redeemed: true,
    });
    await expire(beforeJob); // the job afterwards: nothing more
    expect((await state(beforeJob)).events).toHaveLength(2);
    // (b) The job ran first (UNKNOWN, no level): the report moves nothing on the axis, the
    // level becomes self_reported, the cost is metered.
    await expire(afterJob);
    expect(await state(afterJob)).toMatchObject({ execution: "UNKNOWN", level: null });
    const r2 = await report(afterJob, {
      outcome: "failed",
      cost: { state: "reported", items: [] },
    });
    expect(r2).toMatchObject({ late: true, executionStatus: "UNKNOWN", usage: [] });
    expect(await state(afterJob)).toEqual({
      ...ISSUED,
      execution: "UNKNOWN",
      level: "self_reported",
      hold: "METERED",
      events: ["DISPATCHING:token", "UNKNOWN:token_expiry"],
      reports: 1,
      redeemed: true,
    });
    // (c) A kill switch never closes the report: A's token is revoked by the switch and its
    // report is late; B, not covered, reports live.
    await setKillSwitch(app, ten.A.org, {
      userId: ten.A.user,
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: "test",
    });
    const r3 = await report(revoked, { cost: { state: "reported", items: [item("late-3", "1")] } });
    expect(r3).toMatchObject({ late: true, executionStatus: "UNKNOWN" });
    expect(await state(revoked)).toMatchObject({
      level: "self_reported",
      hold: "METERED",
      events: ["DISPATCHING:token", "UNKNOWN:report"],
    });
    expect(await report(live)).toMatchObject({ late: false, executionStatus: "SUCCEEDED" });
    await setKillSwitch(app, ten.A.org, {
      userId: ten.A.user,
      scope: "org",
      apiKeyId: null,
      state: "off",
      reason: "test",
    });
    // A late report never raises the level or moves the axis: nobody can state `late` either.
    const forged = await started("B", { seconds: 2 });
    await wait(3_100);
    await pgx.admin.insert(executionReports).values({
      orgId: ten.B.org,
      actionId: forged.action,
      tokenId: forged.tokenId,
      apiKeyId: keys.B1,
      outcome: "succeeded",
      costState: "unknown",
      late: false,
      idempotencyKey: "forged",
      fingerprint: hex("forged"),
      reportedAt: new Date(Date.now() - HOUR),
    });
    const [row] = await pgx.admin
      .select()
      .from(executionReports)
      .where(eq(executionReports.actionId, forged.action));
    expect(row?.late).toBe(true);
    expect(Math.abs((row?.reportedAt.getTime() ?? 0) - Date.now())).toBeLessThan(10_000);
  });

  it("cost: unknown keeps the hold; an empty list meters 0; overage blocks the budget and the report is stored", async () => {
    const empty = await started("A");
    await report(empty, { cost: { state: "reported", items: [] } });
    expect(await state(empty)).toMatchObject({ hold: "METERED", entries: [], reports: 1 });
    const over = await started("B", { cap: 100n });
    const r = await report(over, {
      cost: { state: "reported", items: [item("ov-1", "60"), item("ov-2", "41")] },
    });
    expect(r.usage.map((u) => u.status)).toEqual(["recorded", "recorded"]);
    expect(await state(over)).toMatchObject({
      execution: "SUCCEEDED",
      hold: "METERED",
      entries: ["metered 41/1", "metered 60/1", "overage 1/1"],
      reports: 1,
    });
    const blockedOf = async (k: K) =>
      (await pgx.admin.select().from(budgets).where(eq(budgets.id, ten[k].budget)))[0]
        ?.blockedReason;
    expect(await blockedOf("B")).toBe("overage");
    expect(await blockedOf("A")).toBeNull();
    await pgx.admin
      .update(budgets)
      .set({ blockedAt: null, blockedReason: null })
      .where(eq(budgets.id, ten.B.budget));

    // An operator does not settle the hold while the execution is open (C4 review of #757) …
    const open = await started("A");
    const settle = (s: Started, decision: "not_charged" | "charged_at_cap") =>
      withOrg(app, ten[s.k].org, (tx) =>
        settleUnknown(tx, { operationId: s.op, userId: ten[s.k].user, decision, note: "checked" }),
      );
    expect(await codeOf(settle(open, "not_charged"))).toBe("outcome_not_unknown");
    expect(await codeOf(settle(open, "charged_at_cap"))).toBe("outcome_not_unknown");
    expect(await state(open)).toEqual(ISSUED);
    // … but may once it is UNKNOWN. A report that comes after that is stored, its usage kept in
    // an alert and not metered: nothing reported is lost, and nothing is counted twice.
    const settled = await started("B", { seconds: 2 });
    await wait(3_100);
    await expire(settled);
    await settle(settled, "not_charged");
    const lateReport = await report(settled, {
      cost: { state: "reported", items: [item("after-1", "77"), item("after-2", "3")] },
    });
    expect(lateReport).toMatchObject({ late: true, executionStatus: "UNKNOWN" });
    expect(lateReport.usage).toEqual([
      { provider: "openai", providerRequestId: "after-1", status: "unsettled" },
      { provider: "openai", providerRequestId: "after-2", status: "unsettled" },
    ]);
    expect(await state(settled)).toMatchObject({ hold: "RELEASED", entries: [], reports: 1 });
    const [alert] = await pgx.admin
      .select()
      .from(costAlerts)
      .where(eq(costAlerts.operationId, settled.op));
    expect(alert).toMatchObject({
      orgId: ten.B.org,
      kind: "unsettled_report",
      data: {
        report_id: lateReport.reportId,
        hold: "RELEASED",
        items: [
          { provider: "openai", provider_request_id: "after-1", amount_micros: "77" },
          { provider: "openai", provider_request_id: "after-2", amount_micros: "3" },
        ],
      },
    });
  });

  it("verification after a report: never for a failed or unknown report, and not without stored evidence", async () => {
    const ok = await started("A");
    const failed = await started("B");
    const unknown = await started("A");
    await report(ok);
    await report(failed, { outcome: "failed" });
    await report(unknown, { outcome: "unknown" });
    const verified = (s: Started) =>
      withOrg(pgx.admin, ten[s.k].org, (tx) =>
        tx.insert(actionEvents).values({
          orgId: ten[s.k].org,
          actionId: s.action,
          axis: "verification",
          fromStatus: "NOT_CHECKED",
          toStatus: "VERIFIED",
          actorKind: "system",
          source: "verify",
          occurredAt: new Date(),
        }),
      );
    await expectDbError(verified(failed), /is not allowed/);
    await expectDbError(verified(unknown), /is not allowed/);
    await expectDbError(verified(ok), /evidence/i);
    for (const s of [ok, failed, unknown]) expect((await state(s)).level).toBe("self_reported");
    // Nobody but the report ends a delegated execution as reported: not even with its source.
    const live = await started("B");
    await expectDbError(
      withOrg(app, ten.B.org, (tx) =>
        tx.insert(actionEvents).values({
          orgId: ten.B.org,
          actionId: live.action,
          axis: "execution",
          fromStatus: "DISPATCHING",
          toStatus: "SUCCEEDED",
          actorKind: "system",
          source: "report",
          occurredAt: new Date(),
        }),
      ),
      /is not allowed/,
    );
  });

  it("tenant and grants: reports are read by their org, written by nobody directly, append-only", async () => {
    const a = await started("A");
    const b = await started("B");
    await report(a);
    await report(b);
    for (const [k, other] of [
      ["A", "B"],
      ["B", "A"],
    ] as const) {
      const seen = await withOrg(app, ten[k].org, (tx) => tx.select().from(executionReports));
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.map((r) => r.orgId)).not.toContain(ten[other].org);
    }
    const fresh = await started("A");
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(executionReports).values({
          orgId: ten.A.org,
          actionId: fresh.action,
          tokenId: fresh.tokenId,
          apiKeyId: keys.A1,
          outcome: "succeeded",
          costState: "unknown",
          late: false,
          idempotencyKey: "direct",
          fingerprint: hex("direct"),
          reportedAt: new Date(),
        }),
      ),
      /permission denied/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) => tx.update(executionReports).set({ outcome: "failed" })),
      /permission denied/,
    );
    await expectDbError(
      pgx.admin.update(executionReports).set({ outcome: "failed" }),
      /append-only/,
    );
    await expectDbError(pgx.admin.delete(executionReports), /append-only/);
    // The owner cannot attach a report to another action's token or another org's rows either.
    await expectDbError(
      pgx.admin.insert(executionReports).values({
        orgId: ten.A.org,
        actionId: fresh.action,
        tokenId: a.tokenId,
        apiKeyId: keys.A1,
        outcome: "succeeded",
        costState: "unknown",
        late: false,
        idempotencyKey: "x",
        fingerprint: hex("x"),
        reportedAt: new Date(),
      }),
      /not this action's/,
    );
    const grants = await queryRows<{
      f: string;
      def: boolean;
      pub: boolean;
      auth: boolean;
      app: boolean;
    }>(
      pgx.admin,
      sql`select p.proname as f, p.prosecdef as def,
                 has_function_privilege('public', p.oid, 'execute') as pub,
                 has_function_privilege('levyrail_auth', p.oid, 'execute') as auth,
                 has_function_privilege('levyrail_app', p.oid, 'execute') as app
          from pg_proc p where p.proname in ('report_execution_result', 'record_reported_usage') order by 1`,
    );
    expect(grants).toEqual([
      { f: "record_reported_usage", def: true, pub: false, auth: false, app: false },
      { f: "report_execution_result", def: true, pub: false, auth: false, app: true },
    ]);
  });

  it("failed with an external id stays FAILED for a type that is not a payment (0080 changes x402.payment only)", async () => {
    for (const k of ["A", "B"] as const) {
      const s = await started(k);
      const answer = await report(s, { outcome: "failed", externalActionId: "0xabc123" });
      expect(answer.executionStatus).toBe("FAILED");
      expect(
        await queryRows<{ to: string; reason: string | null }>(
          pgx.admin,
          sql`select to_status as to, reason from action_events
              where action_id = ${s.action}::uuid and axis = 'execution' and source = 'report'`,
        ),
      ).toEqual([{ to: "FAILED", reason: null }]);
    }
  });
});

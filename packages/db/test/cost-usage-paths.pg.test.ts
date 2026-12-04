// REAL POSTGRES: migration 0054 (LEV-012 S6a, docs/lev-012/spec.md §8.1 and §8.2 items 1–4, 6, 7;
// ADR-004b §1–§2, ADR-007 §2.6). Two tenants without a parent, each with its own site, agent,
// workflows and USD budget. record_usage runs as levyrail_app; record_reported_usage has no
// runtime caller before S7 and runs here as the owner, with the org of the session.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  HoldError,
  UsageError,
  actions,
  budgets,
  costAlerts,
  costReservations,
  modelOperations,
  recordUsage,
  startCall,
  usageRecords,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, hex, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25"; // ≤ 100k prompt: 0.1 / 0.5 per token; above: 0.5 / 2.5
const HOLD = 510_000n; // the cap of 1,000,000 input and 4,000 output tokens
const HOUR = 3_600_000;
const WORKFLOWS = 24;
type K = "A" | "B" | "C";

describePg("record_usage and record_reported_usage (0054, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string; wf: string[] }>;
  const used = { A: 0, B: 0, C: 0 };
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B", "C"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, WORKFLOWS, org));
      const wf: string[] = [];
      for (let i = 0; i < WORKFLOWS; i++)
        wf.push((await withOrg(app, org, (tx) => workflow(tx, t, `w${String(i)}`))).id);
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "", wf };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A `generate` operation with its hold, as the app; PENDING unless `start` is false. */
  const gen = (k: K, o: { start?: boolean; holdMs?: number } = {}) =>
    withOrg(app, ten[k].org, async (tx) => {
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          workflowId: ten[k].wf[used[k]++] ?? "",
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          maxInputTokens: 1_000_000,
          maxOutputTokens: 4_000,
          costCapMicros: HOLD,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: ten[k].budget,
        operationId: op?.id ?? "",
        amountMicros: HOLD,
        expiresAt: new Date(Date.now() + (o.holdMs ?? HOUR)),
      });
      if (o.start !== false) await startCall(tx, op?.id ?? "");
      return op?.id ?? "";
    });
  /** The operation of a delegated action with its hold, as the app; PENDING unless told otherwise. */
  const act = (k: K, cap = 1_000n, o: { start?: boolean; holdMs?: number } = {}) =>
    withOrg(app, ten[k].org, async (tx) => {
      const key = `a${String(++n)}`;
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: ten[k].org,
          type: "http.request",
          agentId: ten[k].agent,
          idempotencyKey: key,
          fingerprint: hex(key),
          targetKind: "generic",
          executionMode: "delegated",
          snapshotSchema: "levyrail.action.v1",
          snapshotHash: hex(`snap:${key}`),
          expiresAt: new Date(T0.getTime() + HOUR),
        })
        .returning();
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          kind: "action",
          actionId: a?.id ?? "",
          currency: "USD",
          costCapMicros: cap,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: ten[k].budget,
        operationId: op?.id ?? "",
        amountMicros: cap,
        expiresAt: new Date(Date.now() + (o.holdMs ?? HOUR)),
      });
      if (o.start !== false) await startCall(tx, op?.id ?? "");
      return op?.id ?? "";
    });
  const usage = (k: K, op: string, requestId: string, inputTokens: number, outputTokens: number) =>
    withOrg(app, ten[k].org, (tx) =>
      recordUsage(tx, { operationId: op, providerRequestId: requestId, inputTokens, outputTokens }),
    );
  interface Item {
    provider?: unknown;
    provider_request_id?: unknown;
    amount_micros?: unknown;
  }
  /** As the result report of S7 will call it: the owner's rights, the tenant of the session. */
  const report = (k: K, op: string, items: unknown, db: Db = pgx.admin) =>
    withOrg(db, ten[k].org, async (tx) =>
      (
        await queryRows<{
          item: number;
          provider: string;
          provider_request_id: string;
          status: string;
        }>(
          tx,
          sql`select * from record_reported_usage(${op}::uuid, ${JSON.stringify(items)}::jsonb)`,
        )
      ).map((r) => `${r.provider}/${r.provider_request_id}:${r.status}`),
    );
  const item = (provider: string, id: string, amount: string): Item => ({
    provider,
    provider_request_id: id,
    amount_micros: amount,
  });
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof UsageError || e instanceof HoldError) return e.code;
      for (let x: unknown = e; x instanceof Error; x = x.cause) {
        const m = /^(operation_not_found|usage_invalid|hold_not_pending):/.exec(x.message);
        if (m?.[1] !== undefined) return m[1];
      }
      return `other: ${String(e)}`;
    }
    return "succeeded";
  };
  /** What the cost axis holds for one operation, read by the owner. */
  const state = async (op: string) => {
    const [o] = await queryRows<{ s: string; over: boolean; hold: string }>(
      pgx.admin,
      sql`select o.cost_status as s, o.over_estimate as over, r.status as hold
          from model_operations o join cost_reservations r on r.operation_id = o.id where o.id = ${op}`,
    );
    const entries = await queryRows<{ e: string }>(
      pgx.admin,
      sql`select kind || ' ' || amount_num::text || '/' || amount_den::text || ' ' || currency as e
          from cost_entries where operation_id = ${op} order by kind, amount_num`,
    );
    const [c] = await queryRows<{ usage: number; events: number; alerts: number }>(
      pgx.admin,
      sql`select (select count(*)::int from usage_records where operation_id = ${op}) as usage,
                 (select count(*)::int from cost_events where operation_id = ${op}) as events,
                 (select count(*)::int from cost_alerts where operation_id = ${op}) as alerts`,
    );
    return {
      status: `${o?.s ?? "?"}/${o?.hold ?? "?"}${o?.over === true ? " over" : ""}`,
      entries: entries.map((x) => x.e),
      ...c,
    };
  };
  const blocked = async (k: K) =>
    (await pgx.admin.select().from(budgets).where(eq(budgets.id, ten[k].budget)))[0]
      ?.blockedReason ?? null;
  const unblock = (k: K) =>
    pgx.admin
      .update(budgets)
      .set({ blockedAt: null, blockedReason: null })
      .where(eq(budgets.id, ten[k].budget));

  it("record_usage: once per request id, priced exactly from the tier of the actual input tokens", async () => {
    const a = await gen("A");
    const before = Date.now();
    expect(await usage("A", a, "req-1", 1_000, 2_000)).toBe("metered");
    const once = {
      status: "METERED/METERED",
      entries: ["metered 1100/1 USD"],
      usage: 1,
      events: 2,
      alerts: 0,
    };
    expect(await state(a)).toEqual(once);
    const [row] = await pgx.admin
      .select()
      .from(usageRecords)
      .where(eq(usageRecords.operationId, a));
    expect(row).toMatchObject({
      source: "provider",
      provider: "anthropic",
      providerRequestId: "req-1",
      inputTokens: 1_000,
      outputTokens: 2_000,
      amountMicros: null,
    });
    const [entry] = await queryRows<{ ref: string; at: Date }>(
      pgx.admin,
      sql`select source_ref as ref, occurred_at as at from cost_entries where operation_id = ${a}`,
    );
    expect(entry?.ref).toBe(`usage:${row?.id ?? ""}`);
    expect(Math.abs(new Date(entry?.at ?? 0).getTime() - before)).toBeLessThan(10_000); // the database clock
    // The same again: nothing. Other numbers, or the id on another operation: an alert, nothing else.
    expect(await usage("A", a, "req-1", 1_000, 2_000)).toBe("duplicate");
    expect(await state(a)).toEqual(once);
    expect(await usage("A", a, "req-1", 1_000, 2_001)).toBe("mismatch");
    expect(await usage("A", a, "req-other", 1_000, 2_000)).toBe("mismatch");
    expect(await state(a)).toEqual({ ...once, alerts: 2 });
    const [alert] = await pgx.admin.select().from(costAlerts).where(eq(costAlerts.operationId, a));
    expect(alert).toMatchObject({
      orgId: ten.A.org,
      kind: "usage_mismatch",
      data: {
        provider_request_id: "req-1",
        input_tokens: 1_000,
        output_tokens: 2_001,
        recorded: { provider_request_id: "req-1", input_tokens: 1_000, output_tokens: 2_000 },
      },
    });
    for (const k of ["A", "B"] as const) {
      // The provider's id is taken, by this tenant or another: the answer says nothing about whose.
      const other = await gen(k);
      expect(await usage(k, other, "req-1", 1_000, 2_000)).toBe("mismatch");
      expect(await state(other)).toEqual({
        status: "PENDING/PENDING",
        entries: [],
        usage: 0,
        events: 1,
        alerts: 1,
      });
      const [seen] = await pgx.admin
        .select()
        .from(costAlerts)
        .where(eq(costAlerts.operationId, other));
      expect(seen?.data).toEqual({
        provider_request_id: "req-1",
        input_tokens: 1_000,
        output_tokens: 2_000,
        recorded: null,
      });
    }
    // Exact amounts; the tier is the one of the tokens actually sent.
    for (const [k, input, output, amount] of [
      ["B", 1, 1, "3/5"],
      ["A", 0, 0, "0/1"],
      ["B", 100_000, 0, "10000/1"],
      ["A", 100_001, 0, "100001/2"],
      ["B", 100_001, 3, "50008/1"],
    ] as const) {
      const op = await gen(k);
      expect(await usage(k, op, `exact-${String(++n)}`, input, output)).toBe("metered");
      expect((await state(op)).entries).toEqual([`metered ${amount} USD`]);
    }
  });

  it("record_usage refuses what is not a PENDING generate operation of the session's org", async () => {
    const a = await gen("A");
    const b = await gen("B");
    const reserved = await gen("A", { start: false });
    const action = await act("A");
    expect(await codeOf(usage("A", b, "x-1", 1, 1))).toBe("operation_not_found");
    expect(await codeOf(usage("A", crypto.randomUUID(), "x-1", 1, 1))).toBe("operation_not_found");
    expect(await codeOf(usage("A", action, "x-1", 1, 1))).toBe("operation_not_found");
    expect(await codeOf(usage("A", reserved, "x-1", 1, 1))).toBe("hold_not_pending");
    for (const [id, input, output] of [
      ["", 1, 1],
      [" \t", 1, 1],
      ["x-1", -1, 1],
      ["x-1", 1, -1],
    ] as const)
      expect(await codeOf(usage("A", a, id, input, output))).toBe("usage_invalid");
    await expectDbError(
      app.execute(sql`select record_usage(${a}::uuid, 'x-1', 1, 1)`),
      /operation_not_found: no org in the session/,
    );
    for (const op of [a, b, reserved, action]) expect((await state(op)).usage).toBe(0);
    // Late usage: after the hold's expires_at the hold is PENDING, still counted, and metered.
    const late = await gen("B", { holdMs: 1_200 });
    await new Promise((r) => setTimeout(r, 1_500));
    expect(await usage("B", late, "late-1", 10, 10)).toBe("metered");
    expect((await state(late)).status).toBe("METERED/METERED");
  });

  it("self-reported usage: once per org, provider and request id; an empty report meters 0", async () => {
    const a1 = await act("A");
    expect(
      await report("A", a1, [
        item("openai", "x1", "700"),
        item("openai", "x1", "300"),
        item("other", "x1", "5"),
      ]),
    ).toEqual(["openai/x1:recorded", "openai/x1:duplicate", "other/x1:recorded"]);
    expect(await state(a1)).toEqual({
      status: "METERED/METERED",
      entries: ["metered 5/1 USD", "metered 700/1 USD"],
      usage: 2,
      events: 2,
      alerts: 0,
    });
    const [row] = await pgx.admin
      .select()
      .from(usageRecords)
      .where(eq(usageRecords.operationId, a1))
      .orderBy(usageRecords.amountMicros);
    expect(row).toMatchObject({
      source: "self_reported",
      provider: "other",
      inputTokens: null,
      outputTokens: null,
      amountMicros: 5n,
    });
    // B used the same id: recorded for B, and B's answer is the same whether or not A used it.
    const b1 = await act("B");
    expect(
      await report("B", b1, [item("openai", "x1", "9"), item("openai", "fresh", "1")]),
    ).toEqual(["openai/x1:recorded", "openai/fresh:recorded"]);
    // A later action of A reports the id again: counted once for the org.
    const a2 = await act("A");
    expect(
      await report("A", a2, [item("openai", "x1", "700"), item("openai", "x2", "40")]),
    ).toEqual(["openai/x1:duplicate", "openai/x2:recorded"]);
    expect((await state(a2)).entries).toEqual(["metered 40/1 USD"]);
    // Two reports of one org with the same id at the same time: counted once.
    const [r1, r2] = [await act("A"), await act("A")];
    const race = await Promise.all([
      report("A", r1, [item("openai", "race", "3")]),
      report("A", r2, [item("openai", "race", "3")]),
    ]);
    expect(race.flat().sort()).toEqual(["openai/race:duplicate", "openai/race:recorded"]);
    // Nothing reported: metered at 0, with no entry.
    const empty = await act("B");
    expect(await report("B", empty, [])).toEqual([]);
    expect(await state(empty)).toEqual({
      status: "METERED/METERED",
      entries: [],
      usage: 0,
      events: 2,
      alerts: 0,
    });
    const [reason] = await queryRows<{ reason: string }>(
      pgx.admin,
      sql`select reason from cost_events where operation_id = ${empty} and to_status = 'METERED'`,
    );
    expect(reason?.reason).toBe("self_reported");
    // Once per operation; only for a PENDING action operation of the session's org.
    expect(await codeOf(report("A", a1, [item("openai", "x9", "1")]))).toBe("hold_not_pending");
    const b2 = await act("B");
    const reserved = await act("A", 1_000n, { start: false });
    const generate = await gen("A");
    expect(await codeOf(report("A", b2, []))).toBe("operation_not_found");
    expect(await codeOf(report("A", generate, []))).toBe("operation_not_found");
    expect(await codeOf(report("A", reserved, []))).toBe("hold_not_pending");
    for (const op of [b2, reserved, generate]) expect((await state(op)).events).toBeLessThan(2);
    // Late: the hold has passed its expires_at and is metered all the same.
    const late = await act("A", 1_000n, { holdMs: 1_200 });
    await new Promise((r) => setTimeout(r, 1_500));
    expect(await report("A", late, [item("openai", "late", "10")])).toEqual([
      "openai/late:recorded",
    ]);
  });

  it("money: only integer strings within the bigint range; at most 50 items; nothing written on refusal", async () => {
    const a = await act("A");
    for (const bad of [
      [item("p", "m1", "1.5")],
      [item("p", "m1", "1e3")],
      [item("p", "m1", "-1")],
      [item("p", "m1", "+1")],
      [item("p", "m1", "01")],
      [item("p", "m1", " 1")],
      [item("p", "m1", "")],
      [item("p", "m1", "9223372036854775808")],
      [item("p", "m1", "99999999999999999999")],
      [{ provider: "p", provider_request_id: "m1", amount_micros: 5 }],
      [{ provider: "p", provider_request_id: "m1" }],
      [{ provider: "p", amount_micros: "5" }],
      [{ provider: " ", provider_request_id: "m1", amount_micros: "5" }],
      [{ provider: "p", provider_request_id: "", amount_micros: "5" }],
      [item("p", "ok", "1"), "not an object"],
      [item("p", "ok", "1"), item("p", "m1", "1.0")], // a good item before a bad one is not kept
      { provider: "p" },
      null,
      Array.from({ length: 51 }, (_, i) => item("p", `many-${String(i)}`, "1")),
    ])
      expect(await codeOf(report("A", a, bad))).toBe("usage_invalid");
    expect(await state(a)).toEqual({
      status: "PENDING/PENDING",
      entries: [],
      usage: 0,
      events: 1,
      alerts: 0,
    });
    // 50 items are taken, and the sum is exact beyond what a double holds.
    const big = await act("C", 20_000_000n); // its own tenant: this spends far beyond any budget
    const fifty = [
      item("p", "big-0", "9007199254740993"),
      ...Array.from({ length: 49 }, (_, i) => item("p", `big-${String(i + 1)}`, "1")),
    ];
    expect((await report("C", big, fifty)).filter((s) => s.endsWith(":recorded"))).toHaveLength(50);
    const [sum] = await queryRows<{ metered: string; overage: string; n: number }>(
      pgx.admin,
      sql`select sum(amount_num) filter (where kind = 'metered')::text as metered,
                 sum(amount_num) filter (where kind = 'overage')::text as overage,
                 count(*) filter (where kind = 'overage')::int as n
          from cost_entries where operation_id = ${big}`,
    );
    expect(sum).toEqual({ metered: "9007199254741042", overage: "9007199234741042", n: 1 });
    expect(await blocked("C")).toBe("overage");
    // The 51st usage row of an operation is refused by the table itself, also for the owner.
    const full = await act("A", 1_000n);
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        for (let i = 0; i < 51; i++)
          await tx.insert(usageRecords).values({
            orgId: ten.A.org,
            operationId: full,
            provider: "p",
            providerRequestId: `row-${String(i)}`,
            source: "self_reported",
            amountMicros: 1n,
          });
      }),
      /at most 50 usage items/,
    );
  });

  it("overage: above the hold → the exact difference, over_estimate and a blocked budget; equal → nothing", async () => {
    // generate: 1,000,000 input and 4,001 output tokens cost 510,002.5 against a hold of 510,000.
    const equal = await gen("B");
    expect(await usage("B", equal, "eq-1", 1_000_000, 4_000)).toBe("metered");
    expect(await state(equal)).toMatchObject({
      status: "METERED/METERED",
      entries: ["metered 510000/1 USD"],
    });
    expect(await blocked("B")).toBeNull();
    const waiting = await gen("A", { start: false });
    const over = await gen("A");
    expect(await usage("A", over, "ov-1", 1_000_000, 4_001)).toBe("metered");
    expect(await state(over)).toMatchObject({
      status: "METERED/METERED over",
      entries: ["metered 1020005/2 USD", "overage 5/2 USD"],
    });
    expect(await blocked("A")).toBe("overage");
    // Blocked: no new hold and no start of a hold that was waiting; the other tenant goes on.
    await expectDbError(gen("A", { start: false }), /budget_blocked:/);
    expect(await codeOf(withOrg(app, ten.A.org, (tx) => startCall(tx, waiting)))).toBe(
      "budget_blocked",
    );
    await gen("B");
    await unblock("A");
    // action: the sum of the new items against the hold.
    const exact = await act("A", 1_000n);
    await report("A", exact, [item("p", "e1", "600"), item("p", "e2", "400")]);
    expect((await state(exact)).status).toBe("METERED/METERED");
    expect(await blocked("A")).toBeNull();
    const above = await act("B", 1_000n);
    await report("B", above, [
      item("p", "o1", "600"),
      item("p", "o2", "401"),
      item("p", "o1", "5000"),
    ]);
    expect(await state(above)).toMatchObject({
      status: "METERED/METERED over",
      entries: ["metered 401/1 USD", "metered 600/1 USD", "overage 1/1 USD"],
    });
    expect(await blocked("B")).toBe("overage");
    expect(await blocked("A")).toBeNull();
    await unblock("B");
    // over_estimate is the metering event's alone: not set by hand, never cleared.
    await expectDbError(
      pgx.admin
        .update(modelOperations)
        .set({ overEstimate: true })
        .where(eq(modelOperations.id, exact)),
      /changes only through cost_events/,
    );
    await expectDbError(
      pgx.admin
        .update(modelOperations)
        .set({ overEstimate: false })
        .where(eq(modelOperations.id, above)),
      /changes only through cost_events/,
    );
  });

  it("tenant and grants: the runtime role reads its own rows, writes none, and cannot report usage itself", async () => {
    const a = await gen("A");
    const b = await gen("B");
    await usage("A", a, "t-1", 5, 5);
    await usage("A", a, "t-1", 6, 6); // an alert of A
    await usage("B", b, "t-2", 5, 5);
    await usage("B", b, "t-2", 6, 6); // an alert of B
    for (const [k, other] of [
      ["A", "B"],
      ["B", "A"],
    ] as const) {
      const seen = await withOrg(app, ten[k].org, async (tx) => ({
        usage: (await tx.select().from(usageRecords)).map((r) => r.orgId),
        alerts: (await tx.select().from(costAlerts)).map((r) => r.orgId),
      }));
      expect(seen.usage.length).toBeGreaterThan(0);
      expect(seen.alerts.length).toBeGreaterThan(0);
      expect([...seen.usage, ...seen.alerts]).not.toContain(ten[other].org);
    }
    const op = await act("A");
    await expectDbError(
      report("A", op, [], app),
      /permission denied for function record_reported_usage/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(costAlerts).values({ orgId: ten.A.org, operationId: a, kind: "usage_mismatch" }),
      ),
      /permission denied/,
    );
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.insert(usageRecords).values({
          orgId: ten.A.org,
          operationId: op,
          provider: "p",
          providerRequestId: "direct",
          source: "self_reported",
          amountMicros: 1n,
        }),
      ),
      /permission denied/,
    );
    // Alerts are append-only and stay inside their org, also for the owner.
    await expectDbError(
      pgx.admin.update(costAlerts).set({ kind: "usage_mismatch" }),
      /append-only/,
    );
    await expectDbError(pgx.admin.delete(costAlerts), /append-only/);
    await expectDbError(
      pgx.admin
        .insert(costAlerts)
        .values({ orgId: ten.B.org, operationId: a, kind: "usage_mismatch" }),
      /another org|same org|cross/i,
    );
    const grants = await queryRows<{ f: string; pub: boolean; auth: boolean; app: boolean }>(
      pgx.admin,
      sql`select p.proname as f,
                 has_function_privilege('public', p.oid, 'execute') as pub,
                 has_function_privilege('levyrail_auth', p.oid, 'execute') as auth,
                 has_function_privilege('levyrail_app', p.oid, 'execute') as app
          from pg_proc p where p.proname in ('record_usage', 'record_reported_usage') order by 1`,
    );
    expect(grants).toEqual([
      { f: "record_reported_usage", pub: false, auth: false, app: false },
      { f: "record_usage", pub: false, auth: false, app: true },
    ]);
  });
});

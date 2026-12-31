// REAL POSTGRES: migration 0055 (LEV-012 S6b, docs/lev-012/spec.md §8.1 and §8.2 items 5, 7;
// ADR-004b §2–§3; issue #745 item 2). Three tenants without a parent, each with its own site,
// agent, user, workflows and USD budget: A and B (paths and isolation), C (the floor of spent).
// The app paths run as levyrail_app; record_reconciliation has no runtime caller and runs here
// as the owner, with the org of the session.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  SettlementError,
  actions,
  budgets,
  costEntries,
  costReservations,
  modelOperations,
  recordProviderRejection,
  recordUsage,
  settleUnknown,
  startCall,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, hex, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
const HOLD = 510_000n; // the cap of 1,000,000 input and 4,000 output tokens
const HOUR = 3_600_000;
const WORKFLOWS = 24;
type K = "A" | "B" | "C";

describePg("provider rejection, operator settlement, reconciliation (0055, real Postgres)", () => {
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
        .values({ orgId: org, currency: "USD", limitMicros: k === "C" ? 1_000n : 100_000_000n })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "", wf };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A `generate` operation with its hold, as the app; PENDING unless `start` is false. */
  const gen = async (k: K, o: { start?: boolean; holdMs?: number } = {}) => {
    const id = await withOrg(app, ten[k].org, async (tx) => {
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
    // The call started over an hour ago: only then may a person settle it (ADR-004d §2.2).
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update cost_events set recorded_at = recorded_at - interval '61 minutes' where operation_id = ${id}::uuid`,
      );
    });
    return id;
  };
  /** The operation of a delegated action with its hold, as the app; PENDING unless told otherwise. */
  const act = (k: K, cap = 1_000n, o: { start?: boolean } = {}) =>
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
        expiresAt: new Date(Date.now() + HOUR),
      });
      if (o.start !== false) await startCall(tx, op?.id ?? "");
      return op?.id ?? "";
    });
  const codeOf = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof SettlementError) return e.code;
      for (let x: unknown = e; x instanceof Error; x = x.cause) {
        const m = /^(operation_not_found|reconciliation_invalid|hold_not_metered):/.exec(x.message);
        if (m?.[1] !== undefined) return m[1];
      }
      return `other: ${String(e)}`;
    }
    return "succeeded";
  };
  /** The hold, the entries and the last event of one operation, read by the owner. */
  const state = async (op: string) => {
    const [r] = await queryRows<{ s: string; os: string }>(
      pgx.admin,
      sql`select r.status as s, o.cost_status as os from cost_reservations r
          join model_operations o on o.id = r.operation_id where r.operation_id = ${op}`,
    );
    const entries = await queryRows<{ e: string }>(
      pgx.admin,
      sql`select kind || ' ' || amount_num::text || '/' || amount_den::text as e
          from cost_entries where operation_id = ${op} order by kind, amount_num`,
    );
    const [c] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from cost_events where operation_id = ${op}`,
    );
    return {
      hold: `${r?.s ?? "?"}/${r?.os ?? "?"}`,
      entries: entries.map((x) => x.e),
      events: c?.n,
    };
  };
  const lastEvent = async (op: string) =>
    (
      await queryRows<{
        to_status: string;
        reason: string | null;
        data: unknown;
        actor_kind: string;
        actor_user_id: string | null;
      }>(
        pgx.admin,
        sql`select to_status, reason, data, actor_kind, actor_user_id from cost_events
            where operation_id = ${op} order by seq desc limit 1`,
      )
    )[0];
  const heldOn = async (k: K) =>
    (
      await queryRows<{ held: string }>(
        pgx.admin,
        sql`select coalesce(sum(amount_micros), 0)::text as held from cost_reservations
            where budget_id = ${ten[k].budget} and status in ('RESERVED', 'PENDING')`,
      )
    )[0]?.held;
  const reject = (k: K, op: string, status: number, errorClass = "invalid_request_error") =>
    withOrg(app, ten[k].org, (tx) => recordProviderRejection(tx, op, status, errorClass));
  const settle = (k: K, op: string, decision: string, o: { user?: string; note?: string } = {}) =>
    withOrg(app, ten[k].org, (tx) =>
      settleUnknown(tx, {
        operationId: op,
        userId: o.user ?? ten[k].user,
        decision: decision as "not_charged",
        note: o.note ?? "checked the provider console: no request with this id",
      }),
    );
  const reconcile = (
    k: K,
    op: string,
    num: string,
    den: string,
    o: { level?: string; ref?: string; db?: Db } = {},
  ) =>
    withOrg(o.db ?? pgx.admin, ten[k].org, (tx) =>
      tx.execute(
        sql`select record_reconciliation(${op}::uuid, ${num}::numeric, ${den}::numeric,
              ${o.level ?? "request"}, ${o.ref ?? "invoice:2026-12"})`,
      ),
    );

  it("a documented provider rejection releases the hold once; nothing else does", async () => {
    for (const [k, status] of [
      ["A", 400],
      ["B", 429],
      ["A", 401],
      ["B", 403],
      ["A", 404],
      ["B", 413],
    ] as const) {
      const op = await gen(k);
      expect(await reject(k, op, status)).toBe(true);
      expect(await state(op)).toEqual({ hold: "RELEASED/RELEASED", entries: [], events: 2 });
      expect(await lastEvent(op)).toMatchObject({
        to_status: "RELEASED",
        reason: "provider_rejected",
        data: { http_status: status, error_class: "invalid_request_error" },
        actor_kind: "system",
      });
      expect(await reject(k, op, status)).toBe(false); // already released: nothing written
      expect((await state(op)).events).toBe(2);
    }
    const a = await gen("A");
    const b = await gen("B");
    // Not a documented rejection: the outcome is unknown and the hold stays.
    for (const status of [200, 402, 408, 409, 500, 502, 503, 529, 0, -400])
      expect(await codeOf(reject("A", a, status))).toBe("rejection_invalid");
    for (const errorClass of ["", " \n\t "])
      expect(await codeOf(reject("A", a, 400, errorClass))).toBe("rejection_invalid");
    // Another tenant's operation, an unknown one, an `action` operation, a hold not yet started.
    const action = await act("A");
    const reserved = await gen("A", { start: false });
    expect(await codeOf(reject("A", b, 400))).toBe("operation_not_found");
    expect(await codeOf(reject("A", crypto.randomUUID(), 400))).toBe("operation_not_found");
    expect(await codeOf(reject("A", action, 400))).toBe("operation_not_found");
    expect(await codeOf(reject("A", reserved, 400))).toBe("hold_not_pending");
    // A metered operation is not released by a late rejection.
    await withOrg(app, ten.A.org, (tx) =>
      recordUsage(tx, {
        operationId: a,
        providerRequestId: "rej-1",
        inputTokens: 1,
        outputTokens: 1,
      }),
    );
    expect(await codeOf(reject("A", a, 400))).toBe("hold_not_pending");
    expect((await state(a)).hold).toBe("METERED/METERED");
    expect((await state(b)).hold).toBe("PENDING/PENDING");
    expect((await state(action)).hold).toBe("PENDING/PENDING");
  });

  it("unknown outcome: the hold stays PENDING and counted until a user of the operation's org settles it", async () => {
    const before = BigInt((await heldOn("A")) ?? "0");
    const expired = await gen("A", { holdMs: 1_200 });
    const action = await act("A", 700n);
    await new Promise((r) => setTimeout(r, 1_500));
    // After its expires_at the hold is still PENDING and still counted.
    expect(BigInt((await heldOn("A")) ?? "0") - before).toBe(HOLD + 700n);
    expect((await state(expired)).hold).toBe("PENDING/PENDING");
    // Refused, and nothing written: another org's user, no user, a blank note, an unknown decision.
    for (const [decision, o, code] of [
      ["not_charged", { user: ten.B.user }, "operation_not_found"],
      ["charged_at_cap", { user: ten.B.user }, "operation_not_found"],
      ["not_charged", { user: crypto.randomUUID() }, "operation_not_found"],
      ["not_charged", { note: "" }, "settle_invalid"],
      ["charged_at_cap", { note: " \n\t 　" }, "settle_invalid"],
      ["charged", {}, "settle_invalid"],
      ["released", {}, "settle_invalid"],
    ] as const)
      expect(await codeOf(settle("A", expired, decision, o))).toBe(code);
    // B's user, in B's own session, does not reach A's operation either.
    expect(await codeOf(settle("B", expired, "not_charged"))).toBe("operation_not_found");
    expect(await state(expired)).toEqual({ hold: "PENDING/PENDING", entries: [], events: 1 });
    // not_charged: released, with the decision recorded.
    await settle("A", expired, "not_charged", { note: "no charge on the invoice" });
    expect(await state(expired)).toEqual({ hold: "RELEASED/RELEASED", entries: [], events: 2 });
    expect(await lastEvent(expired)).toEqual({
      to_status: "RELEASED",
      reason: "operator_not_charged",
      data: { note: "no charge on the invoice" },
      actor_kind: "user",
      actor_user_id: ten.A.user,
    });
    // charged_at_cap: metered at exactly the hold, for both kinds of operation and both tenants.
    await settle("A", action, "charged_at_cap");
    expect(await state(action)).toEqual({
      hold: "METERED/METERED",
      entries: ["metered 700/1"],
      events: 2,
    });
    expect(await lastEvent(action)).toMatchObject({
      reason: "operator_charged_at_cap",
      actor_kind: "user",
      actor_user_id: ten.A.user,
    });
    const b = await gen("B");
    await settle("B", b, "charged_at_cap");
    expect(await state(b)).toEqual({
      hold: "METERED/METERED",
      entries: [`metered ${String(HOLD)}/1`],
      events: 2,
    });
    const [entry] = await pgx.admin
      .select()
      .from(costEntries)
      .where(eq(costEntries.operationId, b));
    expect(entry?.sourceRef).toMatch(/^operator:[0-9a-f-]{36}$/);
    expect(BigInt((await heldOn("A")) ?? "0")).toBe(before);
    // Settled once: a second decision, either way, is refused.
    for (const op of [expired, action])
      for (const decision of ["not_charged", "charged_at_cap"])
        expect(await codeOf(settle("A", op, decision))).toBe("hold_not_pending");
    // A hold that was never started has no unknown outcome to settle.
    const reserved = await act("B", 5n, { start: false });
    expect(await codeOf(settle("B", reserved, "not_charged"))).toBe("hold_not_pending");
  });

  it("reconciliation: the billed amount, exact and reduced, replaces the metered one; no runtime caller", async () => {
    const a = await gen("A");
    const b = await gen("B");
    for (const [k, op] of [
      ["A", a],
      ["B", b],
    ] as const)
      await withOrg(app, ten[k].org, (tx) =>
        recordUsage(tx, {
          operationId: op,
          providerRequestId: `rec-${k}`,
          inputTokens: 1_000,
          outputTokens: 2_000,
        }),
      );
    await expectDbError(
      reconcile("A", a, "1", "1", { db: app }),
      /permission denied for function record_reconciliation/,
    );
    for (const [num, den, o] of [
      ["-1", "1", {}],
      ["1", "0", {}],
      ["1", "-2", {}],
      ["1.5", "1", {}],
      ["1", "2.5", {}],
      ["1", "1", { level: " " }],
      ["1", "1", { ref: "" }],
    ] as const)
      expect(await codeOf(reconcile("A", a, num, den, o))).toBe("reconciliation_invalid");
    expect(await codeOf(reconcile("A", b, "1", "1"))).toBe("operation_not_found");
    const pending = await gen("A");
    const action = await act("A");
    expect(await codeOf(reconcile("A", pending, "1", "1"))).toBe("hold_not_metered");
    expect(await codeOf(reconcile("A", action, "1", "1"))).toBe("operation_not_found");
    await reconcile("A", a, "2200", "4");
    await reconcile("B", b, "0", "7");
    expect(await state(a)).toEqual({
      hold: "RECONCILED/RECONCILED",
      entries: ["metered 1100/1", "reconciled 550/1"],
      events: 3,
    });
    expect((await state(b)).entries).toEqual(["metered 1100/1", "reconciled 0/1"]);
    const [entry] = await pgx.admin
      .select()
      .from(costEntries)
      .where(eq(costEntries.operationId, a))
      .orderBy(costEntries.kind);
    expect(entry).toMatchObject({ kind: "metered" });
    expect(await codeOf(reconcile("A", a, "1", "1"))).toBe("hold_not_metered"); // once
  });

  it("spent is never below 0: a credit does not buy room above the limit", async () => {
    // C: limit 1 000. An operation charged 100, then credited 300 → the month's spent is −200.
    const op = await act("C", 100n);
    await settle("C", op, "charged_at_cap");
    await pgx.admin.insert(costEntries).values({
      orgId: ten.C.org,
      operationId: op,
      kind: "adjustment",
      amountNum: -300n,
      amountDen: 1n,
      currency: "USD",
      sourceRef: "credit:1",
      occurredAt: new Date(),
    });
    await expectDbError(act("C", 1_001n, { start: false }), /budget_exceeded:/);
    await expectDbError(act("C", 1_200n, { start: false }), /budget_exceeded:/);
    await act("C", 1_000n, { start: false }); // the whole limit, no more
    // The other tenants are untouched by C's entries.
    await act("A", 1_000n, { start: false });
  });

  it("grants: the two app paths for levyrail_app only; reconciliation for no runtime role", async () => {
    const grants = await queryRows<{
      f: string;
      pub: boolean;
      auth: boolean;
      app: boolean;
      def: boolean;
    }>(
      pgx.admin,
      sql`select p.proname as f, p.prosecdef as def,
                 has_function_privilege('public', p.oid, 'execute') as pub,
                 has_function_privilege('levyrail_auth', p.oid, 'execute') as auth,
                 has_function_privilege('levyrail_app', p.oid, 'execute') as app
          from pg_proc p where p.proname in
            ('record_provider_rejection', 'operator_settle_unknown', 'record_reconciliation')
          order by 1`,
    );
    expect(grants).toEqual([
      { f: "operator_settle_unknown", def: true, pub: false, auth: false, app: true },
      { f: "record_provider_rejection", def: true, pub: false, auth: false, app: true },
      { f: "record_reconciliation", def: true, pub: false, auth: false, app: false },
    ]);
    const op = await gen("A");
    for (const call of [
      sql`select record_provider_rejection(${op}::uuid, 400, 'x')`,
      sql`select operator_settle_unknown(${op}::uuid, ${ten.A.user}::uuid, 'not_charged', 'note')`,
    ])
      await expectDbError(app.execute(call), /operation_not_found: no org in the session/);
    // The runtime role still writes no cost event or entry itself.
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        tx.execute(
          sql`insert into cost_events (id, org_id, operation_id, from_status, to_status, reason, occurred_at)
              values (gen_random_uuid(), ${ten.A.org}::uuid, ${op}::uuid, 'PENDING', 'RELEASED', 'x', now())`,
        ),
      ),
      /permission denied/,
    );
  });
});

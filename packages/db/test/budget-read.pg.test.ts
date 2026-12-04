// REAL POSTGRES: `readBudget` (docs/lev-012/spec.md §11; api-spec §4.4). Two tenants, a second
// currency; the numbers are compared with what the reserve step itself allows.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type BudgetReading,
  type Db,
  actions,
  budgets,
  costEntries,
  costEvents,
  costReservations,
  modelOperations,
  readBudget,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const HOUR = 3_600_000;
const LIMITS = { A: 1_000_000n, B: 5_000_000n, C: 1_000n, D: 1_000_000n };
type K = keyof typeof LIMITS;
const KS = Object.keys(LIMITS) as K[];

describePg("readBudget (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string }>;
  let eurA = "";
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of KS) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 2, org));
      const [b] = await pgx.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: LIMITS[k] })
        .returning();
      ten[k] = { ...t, budget: b?.id ?? "" };
    }
    const [e] = await pgx.admin
      .insert(budgets)
      .values({ orgId: ten.A.org, currency: "EUR", limitMicros: 777n })
      .returning();
    eurA = e?.id ?? "";
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A delegated action with its hold on the tenant's USD budget, as the app. */
  const hold = (k: K, cap: bigint, expiresAt = new Date(Date.now() + HOUR)) =>
    withOrg(app, ten[k].org, async (tx) => {
      const key = `b${String(++n)}`;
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
        expiresAt,
      });
      return op?.id ?? "";
    });
  const event = (k: K, op: string, from: string, to: string, over: Record<string, unknown> = {}) =>
    pgx.admin.insert(costEvents).values({
      orgId: ten[k].org,
      operationId: op,
      fromStatus: from,
      toStatus: to,
      occurredAt: new Date(),
      ...over,
    });
  const pending = async (k: K, cap: bigint) => {
    const op = await hold(k, cap);
    await event(k, op, "RESERVED", "PENDING");
    return op;
  };
  const entry = (k: K, op: string, num: bigint, den: bigint, over: Record<string, unknown> = {}) =>
    pgx.admin.insert(costEntries).values({
      orgId: ten[k].org,
      operationId: op,
      kind: "metered",
      amountNum: num,
      amountDen: den,
      currency: "USD",
      sourceRef: `fixture:${String(++n)}`,
      occurredAt: new Date(),
      ...over,
    });
  const read = (k: K, currency?: string) =>
    withOrg(app, ten[k].org, (tx) => readBudget(tx, currency));
  const numbers = (r: BudgetReading | string) =>
    typeof r === "string"
      ? r
      : {
          limit: r.limitMicros,
          spent: r.spentMicros,
          held: r.heldMicros,
          available: r.availableMicros,
          blocked: r.blockedReason,
        };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("an untouched budget: the limit is available, the period is the current UTC month", async () => {
    const r = await read("B");
    if (typeof r === "string") throw new Error(r);
    expect(r).toMatchObject({ budgetId: ten.B.budget, currency: "USD" });
    expect(numbers(r)).toEqual({
      limit: 5_000_000n,
      spent: 0n,
      held: 0n,
      available: 5_000_000n,
      blocked: null,
    });
    const now = new Date();
    expect(r.periodStart.toISOString()).toBe(
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(),
    );
    expect(r.periodEnd.toISOString()).toBe(
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString(),
    );
    // The session's time zone does not move the month.
    for (const zone of ["Pacific/Kiritimati", "Etc/GMT+12"]) {
      const z = await withOrg(app, ten.B.org, async (tx) => {
        await tx.execute(sql`select set_config('TimeZone', ${zone}, true)`);
        return readBudget(tx);
      });
      expect(z).toEqual(r);
    }
  });

  it("which budget: the only one, the named one, currency_required, not_found; never another tenant's", async () => {
    // A has USD and EUR.
    expect(await read("A")).toBe("currency_required");
    expect(await read("A", "EUR")).toMatchObject({ budgetId: eurA, limitMicros: 777n });
    expect(await read("A", "USD")).toMatchObject({ budgetId: ten.A.budget });
    expect(await read("A", "PLN")).toBe("not_found");
    // B has only USD: it never sees A's EUR budget, also by naming the currency.
    expect(await read("B")).toMatchObject({ budgetId: ten.B.budget });
    expect(await read("B", "EUR")).toBe("not_found");
    // An org without a budget, and no org in the session.
    const empty = await createOrg(pgx.admin, "empty");
    expect(await withOrg(app, empty, (tx) => readBudget(tx))).toBe("not_found");
    expect(await app.transaction((tx) => readBudget(tx as unknown as Db))).toBe("not_found");
  });

  it("held: live RESERVED and every PENDING hold; expired and released holds count nothing", async () => {
    await hold("A", 100n);
    await hold("A", 40n, new Date(Date.now() + 1_500));
    await pending("A", 7n);
    const gone = await hold("A", 1_000n);
    await event("A", gone, "RESERVED", "RELEASED", { reason: "test" });
    expect(numbers(await read("A", "USD"))).toMatchObject({ held: 147n, available: 999_853n });
    await wait(1_700);
    // The short hold expired on the wall clock; the PENDING one never does.
    expect(numbers(await read("A", "USD"))).toMatchObject({ held: 107n, available: 999_893n });
    // The other currency and the other tenant are untouched.
    expect(numbers(await read("A", "EUR"))).toMatchObject({ held: 0n, available: 777n });
    expect(numbers(await read("B"))).toMatchObject({ held: 0n, available: 5_000_000n });
  });

  it("spent: an exact sum rounded up once; reconciled replaces metered; other months and overage notes are not counted", async () => {
    const p1 = await pending("D", 0n);
    const p2 = await pending("D", 0n);
    // 1/3 + 1/3 of a micro-unit: 2/3 → 1 (rounding each entry up would say 2).
    await entry("D", p1, 1n, 3n);
    await entry("D", p2, 1n, 3n);
    expect(numbers(await read("D"))).toMatchObject({ spent: 1n, held: 0n, available: 999_999n });
    // + 1/3 → exactly 1; + 1/7 → 8/7 → 2.
    await entry("D", p2, 1n, 3n);
    expect(numbers(await read("D"))).toMatchObject({ spent: 1n, available: 999_999n });
    await entry("D", p2, 1n, 7n);
    expect(numbers(await read("D"))).toMatchObject({ spent: 2n, available: 999_998n });
    // An earlier month and an overage annotation add nothing.
    await entry("D", p1, 500_000n, 1n, {
      kind: "adjustment",
      occurredAt: new Date(Date.now() - 40 * 24 * HOUR),
    });
    await entry("D", p2, 5n, 1n, { kind: "overage" });
    expect(numbers(await read("D"))).toMatchObject({ spent: 2n });
    // p3: charged at its cap (100) by an operator, then reconciled to 1/2 → only the reconciled amount counts; an
    // adjustment of this month is added. 8/7 + 1/2 + 10 = 11 + 9/14 → 12.
    const p3 = await pending("D", 100n);
    expect(numbers(await read("D"))).toMatchObject({ spent: 2n, held: 100n });
    await pgx.admin.transaction(async (tx) => {
      const id = crypto.randomUUID();
      await tx.insert(costEntries).values({
        orgId: ten.D.org,
        operationId: p3,
        kind: "metered",
        amountNum: 100n,
        amountDen: 1n,
        currency: "USD",
        sourceRef: `operator:${id}`,
        occurredAt: new Date(),
      });
      await tx.insert(costEvents).values({
        id,
        orgId: ten.D.org,
        operationId: p3,
        fromStatus: "PENDING",
        toStatus: "METERED",
        occurredAt: new Date(),
        actorKind: "user",
        actorUserId: ten.D.user,
        reason: "operator_charged_at_cap",
        data: { note: "console shows a charge" },
      });
    });
    // Metered: the hold is spent, not held any more.
    expect(numbers(await read("D"))).toMatchObject({ spent: 102n, held: 0n });
    await entry("D", p3, 1n, 2n, { kind: "reconciled", level: "invoice" });
    await entry("D", p3, 10n, 1n, { kind: "adjustment" });
    expect(numbers(await read("D"))).toEqual({
      limit: 1_000_000n,
      spent: 12n,
      held: 0n,
      available: 999_988n,
      blocked: null,
    });
    // The read agrees with the reserve step: `available` fits, one more micro-unit does not.
    const fits = await hold("D", 999_988n);
    expect(numbers(await read("D"))).toMatchObject({ held: 999_988n, available: 0n });
    await expectDbError(hold("D", 1n), /budget_exceeded/);
    await event("D", fits, "RESERVED", "RELEASED", { reason: "test" });
    await expectDbError(hold("D", 999_989n), /budget_exceeded/);
  });

  it("after an overage: blocked with its reason, and a negative available amount", async () => {
    const p = await pending("C", 900n);
    await entry("C", p, 2_501n, 2n);
    await pgx.admin.execute(
      sql`update budgets set blocked_at = now(), blocked_reason = 'overage' where id = ${ten.C.budget}`,
    );
    // limit 1000 − held 900 − ⌈1250.5⌉ = −1151.
    expect(numbers(await read("C"))).toEqual({
      limit: 1_000n,
      spent: 1_251n,
      held: 900n,
      available: -1_151n,
      blocked: "overage",
    });
  });

  it("a net credit this month never shows room above the limit (the reserve step clamps spent at 0)", async () => {
    const before = numbers(await read("B"));
    if (typeof before === "string") throw new Error(before);
    const p = await pending("B", 100n);
    await entry("B", p, -300n, 1n, { kind: "adjustment" });
    const r = numbers(await read("B"));
    await expectDbError(hold("B", before.limit - 100n + 1n), /budget_exceeded/);
    expect(r).toMatchObject({ spent: 0n, available: before.limit - 100n });
  });
});

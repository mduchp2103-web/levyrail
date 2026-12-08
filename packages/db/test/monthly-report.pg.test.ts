// REAL POSTGRES, F3 §4 (docs/debut/f3-whitelabel-report-spec.md; docs/api-spec-v1.md §4.12): the
// cost of a managed action in `readMonthlyReport`. A workflow's generation is paid once: its first
// action carries it, a later action of the same workflow does not, so the rows add up to the
// total. Metered, reconciled, released and held are four different answers (hard rule 7). Two
// tenants (A, B), each with its own site, drafts and budget; reads run as levyrail_app.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  actionEvents,
  budgets,
  costEntries,
  costEvents,
  costReservations,
  modelOperations,
  readMonthlyReport,
  usageRecords,
  withOrg,
  withOrgSnapshot,
} from "../src/index.js";
import {
  type Tenant,
  action,
  authorize,
  move,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
const THIS = new Date().toISOString().slice(0, 7);
type Status = "PENDING" | "METERED" | "RECONCILED" | "RELEASED";

describePg("monthly report: the cost of managed actions (F3 §4, real Postgres)", () => {
  let pgx: FreshPostgres;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  const client = async (name: string) => {
    const org = await createOrg(pgx.admin, name);
    const t = await withOrg(pgx.app, org, (tx) => tenant(tx, name, 5, org));
    const [b] = await pgx.admin
      .insert(budgets)
      .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
      .returning();
    return { ...t, budget: b?.id ?? "" };
  };
  /** The generation operation of a workflow, taken to `status` as the cost write paths do. */
  const generation = async (t: Tenant & { budget: string }, workflowId: string, status: Status) => {
    const db = pgx.admin;
    const cap = 510_000n;
    const op = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(modelOperations)
        .values({
          orgId: t.org,
          workflowId,
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          maxInputTokens: 1_000_000,
          maxOutputTokens: 4_000,
          costCapMicros: cap,
        })
        .returning();
      if (row === undefined) throw new Error("no operation");
      await tx.insert(costReservations).values({
        orgId: t.org,
        budgetId: t.budget,
        operationId: row.id,
        amountMicros: cap,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      return row;
    });
    const row = { orgId: t.org, operationId: op.id, occurredAt: new Date() };
    const entry = { ...row, currency: "USD" };
    if (status === "RELEASED") {
      await db
        .insert(costEvents)
        .values({ ...row, fromStatus: "RESERVED", toStatus: "RELEASED", reason: "not_called" });
      return;
    }
    await db.insert(costEvents).values({ ...row, fromStatus: "RESERVED", toStatus: "PENDING" });
    if (status === "PENDING") return;
    await db.transaction(async (tx) => {
      const [usage] = await tx
        .insert(usageRecords)
        .values({
          ...row,
          provider: "anthropic",
          providerRequestId: `req_${op.id}`,
          inputTokens: 1,
          outputTokens: 1,
        })
        .returning();
      // 25001/3 micro-units: an exact fractional amount, shown rounded up (8334).
      await tx.insert(costEntries).values({
        ...entry,
        kind: "metered",
        amountNum: 25_001n,
        amountDen: 3n,
        sourceRef: `usage:${usage?.id ?? ""}`,
      });
      await tx.insert(costEvents).values({ ...row, fromStatus: "PENDING", toStatus: "METERED" });
    });
    if (status === "METERED") return;
    await db.transaction(async (tx) => {
      await tx.insert(costEntries).values({
        ...entry,
        kind: "reconciled",
        amountNum: 8_400n,
        amountDen: 1n,
        sourceRef: "bill",
        level: "project_period",
      });
      await tx.insert(costEvents).values({ ...row, fromStatus: "METERED", toStatus: "RECONCILED" });
    });
  };
  const managed = async (t: Tenant & { budget: string }, key: string, status: Status | null) => {
    const w = await withOrg(pgx.app, t.org, (tx) => workflow(tx, t, `w-${key}`));
    const a = await withOrg(pgx.app, t.org, (tx) => action(tx, t, w, `a-${key}`));
    if (status !== null) await generation(t, w.id, status);
    return { w, id: a.id, row: a };
  };
  const read = (t: Tenant, limit = 500) =>
    withOrgSnapshot(pgx.app, t.org, (tx) => readMonthlyReport(tx, { month: THIS, limit }));

  it("metered, reconciled, released and held are four answers; a workflow's cost is counted once", async () => {
    const a = await client("MrgA");
    const b = await client("MrgB");
    const reconciled = await managed(a, "1", "RECONCILED");
    const metered = await managed(a, "2", "METERED");
    const released = await managed(a, "3", "RELEASED");
    const held = await managed(a, "4", "PENDING");
    const bare = await managed(a, "5", null);
    // The first action of workflow 1 ended; a second action of the same workflow follows it.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update actions set authorization_status = 'REJECTED', closed_at = now() where id = ${reconciled.id}::uuid`,
      );
    });
    const again = await withOrg(pgx.app, a.org, (tx) => action(tx, a, reconciled.w, "a-1b", "v2"));
    const other = await managed(b, "1", "METERED");
    // An UNKNOWN end that the system reconciled is not "settled by the customer".
    await withOrg(pgx.app, a.org, async (tx) => {
      await authorize(tx, a, bare.row);
      await queue(tx, a, bare.row);
      await move(tx, a.org, bare.id, "execution", "QUEUED", "DISPATCHING");
      await move(tx, a.org, bare.id, "execution", "DISPATCHING", "UNKNOWN");
      await tx.insert(actionEvents).values({
        orgId: a.org,
        actionId: bare.id,
        axis: "execution",
        fromStatus: "UNKNOWN",
        toStatus: "SUCCEEDED",
        actorKind: "system",
        source: "reconcile",
        occurredAt: new Date(),
      });
    });

    const out = await read(a);
    expect(out.rows.map((r) => [r.outcome, r.approval, r.settledByCustomer])[1]).toEqual([
      "SUCCEEDED",
      "approved",
      false,
    ]);
    expect(out.rows.map((r) => [r.actionId, r.cost])).toEqual([
      [again.id, { state: "not_applicable" }],
      [bare.id, { state: "not_applicable" }],
      [held.id, { state: "pending" }],
      [released.id, { state: "not_applicable" }],
      [
        metered.id,
        { state: "metered", amountMicros: 8_334n, selfReportedMicros: 0n, currency: "USD" },
      ],
      [
        reconciled.id,
        { state: "reconciled", amountMicros: 8_400n, selfReportedMicros: 0n, currency: "USD" },
      ],
    ]);
    expect(out.cost).toEqual([
      {
        currency: "USD",
        meteredMicros: 8_334n,
        selfReportedMicros: 0n,
        measuredMicros: 8_334n,
        reconciledMicros: 8_400n,
        pendingActions: 1,
      },
    ]);
    expect(out.totals.proposed).toBe(6);
    // A managed target is the site's host, never its path.
    expect(new Set(out.rows.map((r) => r.target)).size).toBe(1);
    expect(out.rows[0]?.target).toMatch(/^[a-z0-9.-]+(:\d+)?$/);

    const forB = await read(b);
    expect(forB.rows.map((r) => [r.actionId, r.cost.state])).toEqual([[other.id, "metered"]]);
    expect(forB.cost).toEqual([
      {
        currency: "USD",
        meteredMicros: 8_334n,
        selfReportedMicros: 0n,
        measuredMicros: 8_334n,
        reconciledMicros: 0n,
        pendingActions: 0,
      },
    ]);
  });

  it("two fractional amounts are added exactly before rounding up; bad input is refused", async () => {
    const a = await client("MrgC");
    const b = await client("MrgD");
    await managed(a, "1", "METERED");
    await managed(a, "2", "METERED");
    await managed(b, "1", "METERED");
    // 25001/3 twice is 50002/3 = 16667.33…: 16668, not 8334 + 8334.
    expect((await read(a)).cost[0]?.meteredMicros).toBe(16_668n);
    expect((await read(a, 1)).more).toBe(true);
    const bad = (month: string, limit: number) =>
      withOrgSnapshot(pgx.app, a.org, (tx) => readMonthlyReport(tx, { month, limit }));
    await expect(bad("2026-13", 10)).rejects.toThrow(RangeError);
    await expect(bad(THIS, 0)).rejects.toThrow(RangeError);
  });
});

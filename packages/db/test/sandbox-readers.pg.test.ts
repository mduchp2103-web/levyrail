// REAL POSTGRES: migration 0092 (ADR-014 §2.2; the merge-order condition of #1126) under role
// levyrail_app. An org that has a sandbox key, a sandbox budget and sandbox actions reads its
// budget, its monthly report and its anomalies exactly as with the real rows alone, and the
// operator's counts of budgets too. Every case makes its own two tenants (A, B), each with its
// own site, agent, user, real USD budget and keys.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  apiKeys,
  readBudget,
  readMonthlyReport,
  scanAnomalies,
  withOrg,
} from "../src/index.js";
import { hex } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const LIMIT = 1_000_000n;
const SANDBOX_LIMIT = 10_000n;

interface Sandboxed extends DelegatedTenant {
  /** The tenant as its sandbox key sees it: the sandbox budget in place of the real one. */
  sandbox: DelegatedTenant;
  sandboxKey: string;
}

describePg("the readers skip the sandbox rows (0092, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  /** Gives `t` a sandbox key and its sandbox budget (made the way the product will make it). */
  const withSandbox = async (t: DelegatedTenant): Promise<Sandboxed> => {
    const tag = `sr${String(++n).padStart(6, "0")}`;
    const [k] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: t.org,
        prefix: `lr_test_${tag}`,
        secretHash: hex(tag),
        scopes: ["actions:write"],
        agentId: t.agent,
        sandbox: true,
      })
      .returning({ id: apiKeys.id });
    const [b] = await withOrg(app, t.org, (tx) =>
      queryRows<{ id: string }>(
        tx,
        sql`select ensure_sandbox_budget('USD', ${SANDBOX_LIMIT}::numeric) as id`,
      ),
    );
    return { ...t, sandbox: { ...t, budget: b?.id ?? "" }, sandboxKey: k?.id ?? "" };
  };
  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `SrA${k}`, LIMIT),
      await delegatedTenant(pgx, `SrB${k}`, LIMIT),
    ];
  };
  /** A sandbox action of `t` with a hold of `cap` on the sandbox budget, ended as `outcome`. */
  const sandboxAction = async (
    t: Sandboxed,
    outcome: "succeeded" | "failed" | "unknown" | null,
    cap = 100n,
  ) => {
    const s = await startDelegated(app, t.sandbox, t.sandboxKey, { cap, sandbox: true });
    if (outcome !== null) await reportDelegated(app, s, outcome);
    return s;
  };
  const budget = (t: DelegatedTenant, currency?: string) =>
    withOrg(app, t.org, (tx) => readBudget(tx, currency));
  const month = new Date().toISOString().slice(0, 7);
  const report = async (t: DelegatedTenant) => {
    const r = await withOrg(app, t.org, (tx) => readMonthlyReport(tx, { month, limit: 100 }));
    // The one field that is the reading's own time.
    return JSON.parse(
      JSON.stringify({ ...r, generatedAt: null }, (_k, v: unknown) =>
        typeof v === "bigint" ? v.toString() : v,
      ),
    ) as unknown;
  };
  const alerts = (t: DelegatedTenant) =>
    admin<{ rule: string; api_key_id: string | null; budget_id: string | null }>(
      sql`select rule, api_key_id, budget_id from anomaly_alerts where org_id = ${t.org} order by recorded_at`,
    );
  const switches = (t: DelegatedTenant) =>
    admin<{ scope: string; api_key_id: string | null; state: string }>(
      sql`select scope, api_key_id, state from kill_switches where org_id = ${t.org} order by seq`,
    );
  const ops = async () =>
    (
      await admin<{ over: number; blocked: number }>(
        sql`select budgets_over_80pct as over, budgets_blocked as blocked from ops_snapshot()`,
      )
    )[0];

  it("the budget reading is the real budget's, with or without the sandbox rows", async () => {
    const [a0, b0] = await pair();
    // Some real activity first, in both tenants.
    for (const t of [a0, b0]) {
      await reportDelegated(
        app,
        await startDelegated(app, t, t.keys[0], { cap: 700n }),
        "succeeded",
      );
      await startDelegated(app, t, t.keys[1], { cap: 300n, token: false });
    }
    const before = { a: await budget(a0), b: await budget(b0) };
    expect(before.a).toMatchObject({ budgetId: a0.budget, limitMicros: LIMIT });
    const a = await withSandbox(a0);
    // Not "currency_required": the org still has one budget as far as the customer can see.
    expect(await budget(a)).toEqual(before.a);
    expect(await budget(a, "USD")).toEqual(before.a);
    await sandboxAction(a, "succeeded", 4_000n);
    await sandboxAction(a, null, 5_000n);
    expect(await budget(a)).toEqual(before.a);
    expect(await budget(a, "USD")).toEqual(before.a);
    expect(await budget(b0)).toEqual(before.b);
    // A real hold still moves it, by exactly its amount.
    await startDelegated(app, a, a.keys[0], { cap: 50n, token: false });
    const after = await budget(a);
    expect(after).toMatchObject({ budgetId: a0.budget });
    expect(typeof after === "string" ? null : after.heldMicros).toBe(
      (typeof before.a === "string" ? 0n : before.a.heldMicros) + 50n,
    );
  });

  it("the monthly report counts no sandbox action and no sandbox cost", async () => {
    const [a0, b0] = await pair();
    for (const t of [a0, b0]) {
      await reportDelegated(
        app,
        await startDelegated(app, t, t.keys[0], { cap: 700n }),
        "succeeded",
      );
      await reportDelegated(app, await startDelegated(app, t, t.keys[1], { cap: 200n }), "failed");
      await startDelegated(app, t, t.keys[1], { cap: 300n, token: false });
    }
    const before = { a: await report(a0), b: await report(b0) };
    expect(JSON.stringify(before.a)).toContain('"proposed":3');
    const a = await withSandbox(a0);
    await sandboxAction(a, "succeeded", 400n);
    await sandboxAction(a, "failed", 300n);
    await sandboxAction(a, "unknown", 200n);
    await sandboxAction(a, null, 100n);
    expect(await report(a)).toEqual(before.a);
    expect(await report(b0)).toEqual(before.b);
    // The sandbox actions are there; they are only not the report's.
    const [{ c } = { c: 0 }] = await admin<{ c: number }>(
      sql`select count(*)::int as c from actions where org_id = ${a.org} and sandbox`,
    );
    expect(c).toBe(4);
  });

  it("failures and spend of sandbox actions raise no alert and no switch; the same on real rows does", async () => {
    const [a0, b] = await pair();
    const a = await withSandbox(a0);
    // Five bad ends of the sandbox key (the default threshold), and 60% of the sandbox budget held.
    for (let i = 0; i < 5; i++) await sandboxAction(a, i % 2 === 0 ? "failed" : "unknown");
    await sandboxAction(a, null, 6_000n);
    // The control: the same on B's real key and real budget.
    for (let i = 0; i < 5; i++)
      await reportDelegated(app, await startDelegated(app, b, b.keys[0]), i % 2 === 0 ? "failed" : "unknown"); // prettier-ignore
    await startDelegated(app, b, b.keys[1], { cap: (LIMIT * 6n) / 10n, token: false });
    await scanAnomalies(app);
    expect(await alerts(a)).toEqual([]);
    expect(await switches(a)).toEqual([]);
    expect((await alerts(b)).map((x) => [x.rule, x.api_key_id, x.budget_id])).toEqual([
      ["failure_burst", b.keys[0], null],
      ["spend_rate", null, b.budget],
    ]);
    expect(await switches(b)).toEqual([{ scope: "api_key", api_key_id: b.keys[0], state: "on" }]);
    // The sandbox key still works: nothing switched it off.
    await sandboxAction(a, "succeeded");
  });

  it("the operator's budget counts are of real budgets", async () => {
    const [a0, b0] = await pair();
    const a = await withSandbox(a0);
    const b = await withSandbox(b0);
    const before = await ops();
    // Over 80% of each sandbox budget, and one of them blocked.
    await sandboxAction(a, null, 9_000n);
    await sandboxAction(b, null, 9_500n);
    await pgx.admin.execute(
      sql`update budgets set blocked_at = now(), blocked_reason = 'overage' where id = ${a.sandbox.budget}`,
    );
    expect(await ops()).toEqual(before);
    // The control: the same on real budgets counts.
    await startDelegated(app, a, a.keys[0], { cap: (LIMIT * 9n) / 10n, token: false });
    await pgx.admin.execute(
      sql`update budgets set blocked_at = now(), blocked_reason = 'overage' where id = ${b.budget}`,
    );
    expect(await ops()).toEqual({
      over: Number(before?.over) + 1,
      blocked: Number(before?.blocked) + 1,
    });
  });
});

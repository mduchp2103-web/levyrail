// FAILURE 3: a budget exceeded. Real Postgres under role levyrail_app, two tenants, each with its
// own site, workflows and budget.
import {
  actionEvents,
  actions,
  budgets,
  claimJobs,
  costAlerts,
  costEntries,
  costEvents,
  costReservations,
  executionTokens,
  jobs,
  modelOperations,
  outboxEvents,
  recordUsage,
  releaseHold,
  runActionExpiry,
  startCall,
  usageRecords,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { json, missingId, useApiFixture } from "./api-fixture.js";
import {
  type F,
  delegatedWorld,
  postDelegated,
  proposeDelegated,
  report,
  requestToken,
  succeeded,
  wait,
  withToken,
} from "./delegated.js";
import { type Tenant, tenant, workflow } from "../../packages/db/test/action-fixtures.js";
import { createOrg } from "../../packages/db/test/fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../packages/db/test/pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
const HOLD = 510_000n; // ADR-004a §6
const LIMIT = 2_000_000n; // three holds fit (1 530 000), a fourth would not (2 040 000)
const RACERS = 12;

/** ADR-004c §2.4: every (budget, month) where the running total and the raw scan differ. */
const drift = (pg: FreshPostgres) =>
  queryRows<{ budget_id: string; month: string }>(
    pg.admin,
    sql`select budget_id, month::text from budget_month_spent_drift()`,
  );
/**
 * The UTC month of a budget's latest cost entry (not of `now()`, so a run across a month boundary
 * reads the month the flows wrote), with the stored running total and the raw scan for it.
 */
const spentPair = async (pg: FreshPostgres, budget: string) => {
  const [row] = await queryRows<{ stored: string | null; raw: string }>(
    pg.admin,
    sql`with m as (
          select date_trunc('month', max(ce.occurred_at) at time zone 'UTC')::date as month
            from cost_entries ce join cost_reservations cr on cr.operation_id = ce.operation_id
           where cr.budget_id = ${budget})
        select (select s.spent_num::text || '/' || s.spent_den::text from budget_spent_months s
                 where s.budget_id = ${budget} and s.month = m.month) as stored,
               (select r.num::text || '/' || r.den::text
                  from budget_month_spent_raw(${budget}, m.month) r) as raw
          from m where m.month is not null`,
  );
  return row;
};

describePg("budget — concurrent reservations at the limit", () => {
  let pg: FreshPostgres;
  const ten = {} as Record<"A" | "B", Tenant & { budget: string; wf: string[] }>;

  beforeAll(async () => {
    pg = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pg.admin, k);
      const t = await withOrg(pg.app, org, (tx) => tenant(tx, k, RACERS, org));
      const wf: string[] = [];
      for (let i = 0; i < RACERS; i++)
        wf.push((await withOrg(pg.app, org, (tx) => workflow(tx, t, `w${String(i)}`))).id);
      const [b] = await pg.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: LIMIT })
        .returning();
      if (!b) throw new Error("budget missing");
      ten[k] = { ...t, budget: b.id, wf };
    }
  });
  afterAll(async () => {
    await pg.close();
  });

  const reserve = (k: "A" | "B", i: number) =>
    withOrg(pg.app, ten[k].org, async (tx) => {
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          workflowId: ten[k].wf[i] ?? "",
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
        expiresAt: new Date(Date.now() + 3_600_000),
      });
    });

  it("twelve racers per tenant: holds never exceed the limit, and one tenant never uses the other's budget", async () => {
    const results = await Promise.allSettled(
      (["A", "B"] as const).flatMap((k) =>
        Array.from({ length: RACERS }, (_, i) => reserve(k, i).then(() => k)),
      ),
    );
    for (const k of ["A", "B"] as const) {
      const {
        rows: [row],
      } = await pg.adminPool.query<{ held: string; n: string }>(
        `select coalesce(sum(amount_micros), 0)::text as held, count(*)::text as n
           from cost_reservations where budget_id = $1`,
        [ten[k].budget],
      );
      expect(BigInt(row?.held ?? "-1")).toBe(3n * HOLD);
      expect(BigInt(row?.held ?? "-1") <= LIMIT).toBe(true);
      expect(row?.n).toBe("3");
      const granted = results.filter((r) => r.status === "fulfilled" && r.value === k);
      expect(granted).toHaveLength(3);
    }
    const refused = results.filter((r) => r.status === "rejected");
    expect(refused).toHaveLength(2 * (RACERS - 3));
    for (const r of refused) {
      let text = "";
      for (let e: unknown = r.reason; e instanceof Error; e = e.cause) text += e.message;
      expect(text).toMatch(/budget_exceeded/);
    }
    // No operation exists without its hold: a refused racer left nothing behind.
    const {
      rows: [orphans],
    } = await pg.adminPool.query<{ n: string }>(
      `select count(*)::text as n from model_operations o
        where not exists (select 1 from cost_reservations r where r.operation_id = o.id)`,
    );
    expect(orphans?.n).toBe("0");
  });

  it("a tenant cannot reserve against the other tenant's budget", async () => {
    await expect(
      withOrg(pg.app, ten.A.org, (tx) =>
        tx.insert(costReservations).values({
          orgId: ten.A.org,
          budgetId: ten.B.budget,
          operationId: crypto.randomUUID(),
          amountMicros: HOLD,
          expiresAt: new Date(Date.now() + 3_600_000),
        }),
      ),
    ).rejects.toThrow();
  });
});

describePg("budget — delegated mode through the routes (LEV-012, ADR-007 §5)", () => {
  const get = useApiFixture();
  const code = async (r: Response) => ((await json(r)) as { code?: string }).code;
  const opOf = async (f: F, actionId: string) => {
    const [op] = (await f.pg.admin.select().from(modelOperations)).filter(
      (o) => o.actionId === actionId,
    );
    if (op === undefined) throw new Error("no operation for the action");
    return op;
  };
  const holdOf = async (f: F, actionId: string) => {
    const op = await opOf(f, actionId);
    const [hold] = (await f.pg.admin.select().from(costReservations)).filter(
      (r) => r.operationId === op.id,
    );
    const events = (await f.pg.admin.select().from(costEvents)).filter(
      (e) => e.operationId === op.id,
    );
    const entries = (await f.pg.admin.select().from(costEntries)).filter(
      (e) => e.operationId === op.id,
    );
    return { op, hold, events, entries };
  };
  const budgetOf = async (f: F, org: string) =>
    (await f.pg.admin.select().from(budgets)).find((b) => b.orgId === org);

  it("LEV-012 (ADR-007 §5.11): two concurrent proposals whose estimates fit only once → one hold", async () => {
    const f = get();
    // 400 000 fits one estimate of 250 000, never two.
    await delegatedWorld(f, ["A", "B"], 400_000n);
    const replies = await Promise.all(
      Array.from({ length: 8 }, (_, i) => postDelegated(f, "A", `race-${String(i)}`)),
    );
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409, 409, 409, 409]);
    for (const r of replies.filter((x) => x.status === 409))
      expect(await code(r)).toBe("budget_exceeded");
    const holdsA = (await f.pg.admin.select().from(costReservations)).filter(
      (r) => r.orgId === f.A.org,
    );
    expect(holdsA.map((h) => h.amountMicros)).toEqual([250_000n]);
    // A refused proposal leaves no action and no operation behind.
    const actionsA = (await f.pg.admin.select().from(actions)).filter((a) => a.orgId === f.A.org);
    expect(actionsA).toHaveLength(1);
    expect(
      (await f.pg.admin.select().from(modelOperations)).filter((o) => o.orgId === f.A.org),
    ).toHaveLength(1);
    // B's own budget is untouched by A's race.
    expect((await postDelegated(f, "B", "race-0")).status).toBe(201);
  });

  it("LEV-012 (ADR-007 §5.9, §5.11): reported cost above the reservation → full metered entry, exact overage, budget blocked; next propose and token refused", async () => {
    const f = get();
    await delegatedWorld(f);
    const a = await withToken(f, "A", "p1");
    const waiting = await proposeDelegated(f, "A", "p2");
    const b = await withToken(f, "B", "p1");
    // 250 000 held, 312 345 reported.
    const r = await report(f, "A", a.id, succeeded(a.token, 1, 312_345n), "r1");
    expect(r.status).toBe(201);
    const { hold, events, entries } = await holdOf(f, a.id);
    expect(hold?.status).toBe("METERED");
    expect(events.filter((e) => e.toStatus === "METERED")).toHaveLength(1);
    expect(entries.map((e) => [e.kind, e.amountNum, e.amountDen]).sort()).toEqual([
      ["metered", 312_345n, 1n],
      ["overage", 62_345n, 1n],
    ]);
    expect(await budgetOf(f, f.A.org)).toMatchObject({ blockedReason: "overage" });
    expect((await budgetOf(f, f.A.org))?.blockedAt).not.toBeNull();
    const next = await postDelegated(f, "A", "p3");
    expect(next.status).toBe(409);
    expect(await code(next)).toBe("budget_blocked");
    const token = await requestToken(f, "A", waiting, "t1");
    expect(token.status).toBe(409);
    expect(await code(token)).toBe("budget_blocked");
    const still = await holdOf(f, waiting);
    expect(still.hold?.status).toBe("RESERVED");
    expect(still.events.filter((e) => e.toStatus === "PENDING")).toEqual([]);
    expect(
      (await f.pg.admin.select().from(executionTokens)).filter((t) => t.actionId === waiting),
    ).toHaveLength(0);
    // B: not blocked, its report is ordinary.
    expect((await budgetOf(f, f.B.org))?.blockedAt).toBeNull();
    expect((await report(f, "B", b.id, succeeded(b.token, 1), "r1")).status).toBe(201);
    expect((await postDelegated(f, "B", "p2")).status).toBe(201);
  });

  it("LEV-012 (ADR-007 §5.11): hold expired → no token", async () => {
    const f = get();
    await delegatedWorld(f);
    // Through the routes a hold ends with its action (the hold of a delegated proposal takes the
    // action's expiry); a hold that ends first is refused as hold_expired by the database
    // (packages/db/test/execution-tokens.pg.test.ts). Either way: no token, no hold PENDING.
    const a = await proposeDelegated(f, "A", "p1", { expiresInMs: 3_000 });
    const b = await proposeDelegated(f, "B", "p1", { expiresInMs: 3_000 });
    const c = await proposeDelegated(f, "B", "p2");
    // The premise, asserted: the hold ends exactly when its action does.
    for (const id of [a, b]) {
      const action = (await f.pg.admin.select().from(actions)).find((x) => x.id === id);
      expect((await holdOf(f, id)).hold?.expiresAt).toEqual(action?.expiresAt);
    }
    await wait(4_000);
    for (const [side, id] of [
      ["A", a],
      ["B", b],
    ] as const) {
      const r = await requestToken(f, side, id, "t1");
      expect(r.status).toBe(409);
      expect(await code(r)).toBe("action_not_executable");
      expect(
        (await f.pg.admin.select().from(executionTokens)).filter((t) => t.actionId === id),
      ).toHaveLength(0);
      expect((await holdOf(f, id)).hold?.status).toBe("RESERVED");
      expect((await holdOf(f, id)).events.filter((e) => e.toStatus === "PENDING")).toEqual([]);
    }
    expect((await requestToken(f, "B", c, "t1")).status).toBe(201);
  });

  it("LEV-012 (ADR-007 §5.10): one provider_request_id reported for two actions of one org is counted once", async () => {
    const f = get();
    await delegatedWorld(f);
    const a1 = await withToken(f, "A", "p1");
    const a2 = await withToken(f, "A", "p2");
    const b1 = await withToken(f, "B", "p1");
    const first = await report(f, "A", a1.id, succeeded(a1.token, "shared"), "r1");
    expect(first.status).toBe(201);
    expect(await json(first)).toMatchObject({
      cost: { items: [{ provider_request_id: "req-shared", status: "recorded" }] },
    });
    const second = await report(f, "A", a2.id, succeeded(a2.token, "shared"), "r1");
    expect(second.status).toBe(201);
    expect(await json(second)).toMatchObject({
      cost: { items: [{ provider_request_id: "req-shared", status: "duplicate" }] },
    });
    // The same id in another org is that org's own request.
    const other = await report(f, "B", b1.id, succeeded(b1.token, "shared"), "r1");
    expect(other.status).toBe(201);
    expect(await json(other)).toMatchObject({
      cost: { items: [{ provider_request_id: "req-shared", status: "recorded" }] },
    });
    const usage = await f.pg.admin.select().from(usageRecords);
    expect(usage.filter((u) => u.orgId === f.A.org)).toHaveLength(1);
    expect(usage.filter((u) => u.orgId === f.B.org)).toHaveLength(1);
    const metered = async (id: string) =>
      (await holdOf(f, id)).entries.filter((e) => e.kind === "metered");
    expect((await metered(a1.id)).map((e) => e.amountNum)).toEqual([100_000n]);
    expect(await metered(a2.id)).toEqual([]);
  });

  it("LEV-012 (ADR-007 §5.12): deny, reject, cancel and expiry before a token release the hold exactly once", async () => {
    const f = get();
    await delegatedWorld(f);
    const released = async (id: string) => {
      const { hold, events } = await holdOf(f, id);
      expect(hold?.status, id).toBe("RELEASED");
      expect(hold?.releasedAt, id).not.toBeNull();
      expect(
        events.filter((e) => e.toStatus === "RELEASED"),
        id,
      ).toHaveLength(1);
    };
    // Deny: a 201 with DENIED that never takes a hold (api-spec §4.1, ADR-008 §2.2): nothing to
    // release, and no expire job.
    const denied = await postDelegated(f, "A", "deny", { type: "custom.forbidden_wire" });
    expect(denied.status).toBe(201);
    const deniedId = ((await json(denied)) as { action_id: string }).action_id;
    expect((await f.pg.admin.select().from(actions)).find((x) => x.id === deniedId)).toMatchObject({
      authorizationStatus: "DENIED",
    });
    expect((await f.pg.admin.select().from(jobs)).filter((j) => j.actionId === deniedId)).toEqual(
      [],
    );
    expect(
      (await f.pg.admin.select().from(costReservations)).filter((r) => r.orgId === f.A.org),
    ).toHaveLength(0);
    expect(
      (await f.pg.admin.select().from(modelOperations)).filter((o) => o.orgId === f.A.org),
    ).toHaveLength(0);
    // Reject: a person refuses an action that needs approval.
    const reviewed = await postDelegated(f, "A", "review", { type: "custom.review_post" });
    expect(reviewed.status).toBe(201);
    const rv = (await json(reviewed)) as { action_id: string; snapshot_hash: string };
    const rejected = await f.post(`/v1/approvals/${rv.action_id}/decision`, f.keys.humanA, {
      decision: "reject",
      snapshot_hash: rv.snapshot_hash,
    });
    expect(rejected.status).toBe(201);
    await released(rv.action_id);
    // Cancel, twice: the second is the stored answer, never a second release.
    const cancelled = await proposeDelegated(f, "A", "cancel");
    expect((await f.cancel(f.keys.agentA, cancelled)).status).toBe(200);
    expect((await f.cancel(f.keys.agentA, cancelled)).status).toBe(200);
    await released(cancelled);
    // Expiry: the action's expire job, run twice.
    const expiring = await proposeDelegated(f, "A", "expire", { expiresInMs: 3_000 });
    const kept = await proposeDelegated(f, "B", "kept", { expiresInMs: 3_000 });
    await wait(4_000);
    const claimed = await claimJobs(f.pg.app, new Date(), 60, 10, ["expire"]);
    const job = claimed.find((j) => j.actionId === expiring);
    if (job === undefined) throw new Error("no due expire job");
    expect(await withOrg(f.pg.app, job.orgId, (tx) => runActionExpiry(tx, job, new Date()))).toBe(
      "expired",
    );
    expect(
      await withOrg(f.pg.app, job.orgId, (tx) => runActionExpiry(tx, job, new Date())),
    ).not.toBe("expired");
    await released(expiring);
    // B's hold is B's: A's expiry job never touched it.
    expect((await holdOf(f, kept)).hold?.status).toBe("RESERVED");
    // A's budget has all its room back.
    const holdsA = (await f.pg.admin.select().from(costReservations)).filter(
      (r) => r.orgId === f.A.org && r.status !== "RELEASED",
    );
    expect(holdsA).toEqual([]);
  });

  it.each(["unknown", "succeeded"] as const)(
    "LEV-012 (ADR-007 §5.8): outcome %s with cost unknown keeps the hold; the receipt says pending, never 0",
    async (outcome) => {
      const f = get();
      await delegatedWorld(f);
      const a = await withToken(f, "A", "p1");
      const b = await withToken(f, "B", "p1");
      const body = { execution_token: a.token, outcome, cost: { state: "unknown" } };
      const r = await report(f, "A", a.id, body, "r1");
      expect(r.status).toBe(201);
      const answer = (await json(r)) as { execution_status: string; cost: unknown };
      expect(answer.cost).toEqual({ state: "unknown" });
      if (outcome === "unknown") expect(answer.execution_status).toBe("UNKNOWN");
      expect((await report(f, "B", b.id, succeeded(b.token), "r1")).status).toBe(201);

      // The hold is neither released nor metered: the money stays held.
      const held = await holdOf(f, a.id);
      expect(held.hold?.status).toBe("PENDING");
      expect(held.hold?.releasedAt).toBeNull();
      expect(held.entries.filter((e) => e.kind === "metered")).toEqual([]);
      expect(held.events.map((e) => e.toStatus)).not.toContain("METERED");
      expect(held.events.map((e) => e.toStatus)).not.toContain("RELEASED");
      const reservedA = held.hold?.amountMicros;
      if (reservedA === undefined) throw new Error("no hold");
      expect(reservedA).toBeGreaterThan(0n);

      const receiptOf = async (side: "A" | "B", id: string) => {
        const t = side === "A" ? f.A : f.B;
        const key = await f.key(t.org, ["receipts:read"], { agentId: t.agent });
        const res = await f.app.request(`/v1/actions/${id}/receipt`, {
          headers: { Authorization: `Bearer ${key}` },
        });
        expect(res.status).toBe(200);
        return (await res.json()) as {
          execution: { status: string };
          cost: { lines: unknown[]; total: unknown };
        };
      };
      const ra = await receiptOf("A", a.id);
      if (outcome === "unknown") expect(ra.execution.status).toBe("UNKNOWN");
      expect(ra.cost).toMatchObject({
        lines: [
          {
            kind: "action",
            cost_status: "PENDING",
            amount: { state: "pending", reserved_micros: String(reservedA) },
            reserved: { state: "known", amount_micros: String(reservedA) },
            metered: { state: "pending" },
          },
        ],
        total: { state: "pending" },
      });
      // Never a known 0 anywhere in A's cost, whatever the key order (hard rule 7).
      const knownZeros: unknown[] = [];
      const walk = (v: unknown): void => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (typeof v === "object" && v !== null) {
          const o = v as Record<string, unknown>;
          if (o.state === "known" && o.amount_micros === "0") knownZeros.push(o);
          Object.values(o).forEach(walk);
        }
      };
      walk(ra.cost);
      expect(knownZeros).toEqual([]);
      // B, which reported its cost, is metered and known: A's pending state is A's alone.
      const rb = await receiptOf("B", b.id);
      expect(rb.cost).toMatchObject({
        lines: [{ kind: "action", metered: { state: "known", amount_micros: "100000" } }],
        total: { state: "known" },
      });
    },
  );
  it("LEV-016 (ADR-007 §2.7): GET /v1/budget never shows another tenant's budget and holds nothing", async () => {
    const f = get();
    await delegatedWorld(f);
    // B also has a EUR budget; A has USD only; the parent agency has none.
    await f.pg.admin
      .insert(budgets)
      .values({ orgId: f.B.org, currency: "EUR", limitMicros: 3_000_000n });
    await proposeDelegated(f, "A", "a1", { estimate: 400_000n });
    await proposeDelegated(f, "B", "b1", { estimate: 900_000n });
    await proposeDelegated(f, "B", "b2", { estimate: 700_000n });
    const reader = (org: string, principal: { agentId?: string; userId?: string }) =>
      f.key(org, ["actions:read"], principal);
    const readA = await reader(f.A.org, { agentId: f.A.agent });
    const readB = await reader(f.B.org, { userId: f.B.user });
    const readParent = await reader(f.parentOrg, { userId: f.parentUser });
    const ask = (bearer: string, currency?: string) =>
      Promise.resolve(
        f.app.request(`/v1/budget${currency === undefined ? "" : `?currency=${currency}`}`, {
          headers: { Authorization: `Bearer ${bearer}` },
        }),
      );
    const budgetsOf = async (org: string) =>
      (await f.pg.admin.select().from(budgets)).filter((b) => b.orgId === org);
    const heldBy = async (org: string) =>
      (await f.pg.admin.select().from(costReservations))
        .filter((r) => r.orgId === org && r.status === "RESERVED")
        .reduce((sum, r) => sum + r.amountMicros, 0n);
    const everything = async () =>
      JSON.stringify(
        [
          await f.pg.admin.select().from(budgets),
          await f.pg.admin.select().from(costReservations),
          await f.pg.admin.select().from(costEvents),
          await f.pg.admin.select().from(costEntries),
          await f.pg.admin.select().from(costAlerts),
          await f.pg.admin.select().from(jobs),
          await f.pg.admin.select().from(outboxEvents),
          await f.pg.admin.select().from(actions),
          await f.pg.admin.select().from(actionEvents),
          await f.pg.admin.select().from(executionTokens),
        ],
        (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v),
      );
    const before = await everything();

    const [usdA] = await budgetsOf(f.A.org);
    const bAll = await budgetsOf(f.B.org);
    const usdB = bAll.find((b) => b.currency === "USD");
    const eurB = bAll.find((b) => b.currency === "EUR");
    if (usdA === undefined || usdB === undefined || eurB === undefined) throw new Error("budgets");

    // A reads its own budget: its own hold only, none of B's ids or amounts.
    const a = await ask(readA);
    expect(a.status).toBe(200);
    const aText = await a.text();
    expect(JSON.parse(aText)).toMatchObject({
      budget_id: usdA.id,
      currency: "USD",
      limit_micros: "10000000",
      spent_micros: "0",
      held_micros: String(await heldBy(f.A.org)),
      available_micros: String(10_000_000n - (await heldBy(f.A.org))),
    });
    for (const foreign of [usdB.id, eurB.id, String(await heldBy(f.B.org))])
      expect(aText).not.toContain(foreign);
    // B has two budgets: it names the currency, and each is B's own.
    const unnamed = await ask(readB);
    expect(unnamed.status).toBe(400);
    expect(await json(unnamed)).toMatchObject({ code: "validation_failed" });
    expect(await json(await ask(readB, "USD"))).toMatchObject({
      budget_id: usdB.id,
      held_micros: String(await heldBy(f.B.org)),
    });
    // The EUR budget holds none of B's USD holds: one budget, one currency (hard rule 7).
    expect(await json(await ask(readB, "EUR"))).toMatchObject({
      budget_id: eurB.id,
      currency: "EUR",
      limit_micros: "3000000",
      held_micros: "0",
      available_micros: "3000000",
    });
    // A asking for B's currency, and the parent agency asking for any, get the 404 of a currency
    // nobody has: the answer does not tell that another org has such a budget.
    const nobody = await ask(readA, "JPY");
    expect(nobody.status).toBe(404);
    const nobodyText = await nobody.text();
    // … which is the API's generic 404, the same as for an action that does not exist.
    const generic = await f.app.request(`/v1/actions/${missingId}`, {
      headers: { Authorization: `Bearer ${readA}` },
    });
    expect(generic.status).toBe(404);
    expect(nobody.headers.get("content-type")).toBe(generic.headers.get("content-type"));
    expect(nobodyText).toBe(await generic.text());
    for (const [who, r] of [
      ["A for EUR", await ask(readA, "EUR")],
      ["parent", await ask(readParent)],
      ["parent for USD", await ask(readParent, "USD")],
      ["parent for EUR", await ask(readParent, "EUR")],
    ] as const) {
      expect(r.status, who).toBe(404);
      expect(await r.text(), who).toBe(nobodyText);
    }
    // Reading holds nothing and writes nothing.
    expect(await everything()).toBe(before);
    expect(await heldBy(f.A.org)).toBeGreaterThan(0n);
  });
});

describePg("budget — LEV-004 write paths of a generate operation (ADR-004b)", () => {
  let pg: FreshPostgres;
  const ten = {} as Record<"A" | "B", Tenant & { budget: string; wf: string[] }>;
  let used = 0;

  beforeAll(async () => {
    pg = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pg.admin, k);
      const t = await withOrg(pg.app, org, (tx) => tenant(tx, k, 6, org));
      const wf: string[] = [];
      for (let i = 0; i < 6; i++)
        wf.push((await withOrg(pg.app, org, (tx) => workflow(tx, t, `g${String(i)}`))).id);
      const [b] = await pg.admin
        .insert(budgets)
        .values({ orgId: org, currency: "USD", limitMicros: 100_000_000n })
        .returning();
      if (!b) throw new Error("budget missing");
      ten[k] = { ...t, budget: b.id, wf };
    }
  });
  afterAll(async () => {
    await pg.close();
  });

  /** A `generate` operation of `k` with its hold; started (PENDING) unless `start` is false. */
  const gen = (k: "A" | "B", start: boolean) =>
    withOrg(pg.app, ten[k].org, async (tx) => {
      const [op] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten[k].org,
          workflowId: ten[k].wf[used++ % 6] ?? "",
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          maxInputTokens: 1_000_000,
          maxOutputTokens: 4_000,
          costCapMicros: HOLD,
        })
        .returning();
      if (!op) throw new Error("operation missing");
      await tx.insert(costReservations).values({
        orgId: ten[k].org,
        budgetId: ten[k].budget,
        operationId: op.id,
        amountMicros: HOLD,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      if (start) await startCall(tx, op.id);
      return op.id;
    });
  const rowsOf = async (op: string) => ({
    events: (await pg.admin.select().from(costEvents)).filter((e) => e.operationId === op),
    entries: (await pg.admin.select().from(costEntries)).filter((e) => e.operationId === op),
    usage: (await pg.admin.select().from(usageRecords)).filter((u) => u.operationId === op),
    hold: (await pg.admin.select().from(costReservations)).find((r) => r.operationId === op),
  });

  it("LEV-004 (ADR-004b §2): usage with one provider request id is charged once; a differing duplicate changes nothing", async () => {
    const a = await gen("A", true);
    const b = await gen("B", true);
    const use = (k: "A" | "B", op: string, input: number, output: number, id = "msg_same") =>
      withOrg(pg.app, ten[k].org, (tx) =>
        recordUsage(tx, {
          operationId: op,
          providerRequestId: id,
          inputTokens: input,
          outputTokens: output,
        }),
      );
    expect(await use("A", a, 1_000, 200)).toBe("metered");
    const after = await rowsOf(a);
    expect(await use("A", a, 1_000, 200)).toBe("duplicate");
    expect(await use("A", a, 9_000, 900)).toBe("mismatch");
    // A provider request id is the provider's, unique across tenants (ADR-004b §2, 0054): tenant
    // B presenting A's id meters nothing, and its alert never shows A's numbers.
    expect(await use("B", b, 1_000, 200)).toBe("mismatch");
    expect(await use("B", b, 7_000, 70)).toBe("mismatch");
    const later = await rowsOf(a);
    expect(later.entries).toEqual(after.entries);
    expect(later.events).toEqual(after.events);
    expect(later.usage).toHaveLength(1);
    expect(later.entries.filter((e) => e.kind === "metered")).toHaveLength(1);
    const alertsB = (await pg.admin.select().from(costAlerts)).filter((x) => x.orgId === ten.B.org);
    expect(alertsB).toHaveLength(2);
    // Each alert holds exactly what B sent; nothing of A's operation.
    expect(alertsB.map((x) => x.data)).toEqual(
      expect.arrayContaining([
        {
          provider_request_id: "msg_same",
          input_tokens: 1_000,
          output_tokens: 200,
          recorded: null,
        },
        { provider_request_id: "msg_same", input_tokens: 7_000, output_tokens: 70, recorded: null },
      ]),
    );
    expect(JSON.stringify(alertsB)).not.toContain(a);
    expect((await rowsOf(b)).usage).toHaveLength(0);
    expect((await rowsOf(b)).hold?.status).toBe("PENDING");
    // B's own request is metered once.
    expect(await use("B", b, 1_000, 200, "msg_b")).toBe("metered");
    expect(await use("B", b, 1_000, 200, "msg_b")).toBe("duplicate");
    expect((await rowsOf(b)).usage).toHaveLength(1);
  });

  it("LEV-004 (ADR-004b §3): two concurrent releases produce one event and one released_at", async () => {
    const a = await gen("A", false);
    const b = await gen("B", false);
    const release = (op: string) =>
      withOrg(pg.app, ten.A.org, (tx) => releaseHold(tx, op, "cancelled"));
    const results = await Promise.all(Array.from({ length: 8 }, () => release(a)));
    expect(results.filter(Boolean)).toHaveLength(1);
    const { events, hold } = await rowsOf(a);
    expect(events.filter((e) => e.toStatus === "RELEASED")).toHaveLength(1);
    expect(hold?.status).toBe("RELEASED");
    expect(hold?.releasedAt).not.toBeNull();
    const releasedAt = hold?.releasedAt;
    expect(await release(a)).toBe(false);
    expect((await rowsOf(a)).hold?.releasedAt).toEqual(releasedAt);
    // A's session cannot release B's hold: B's stays RESERVED.
    await expect(release(b)).rejects.toMatchObject({ code: "operation_not_found" });
    expect((await rowsOf(b)).hold?.status).toBe("RESERVED");
    expect((await rowsOf(b)).events.filter((e) => e.toStatus === "RELEASED")).toEqual([]);
  });

  it("ADR-004c (#745 item 4): after every write path above, the running total equals the raw scan, per tenant", async () => {
    // Runs after the tests above in this block (they metered entries for both tenants, and a
    // duplicate that must not count); alone it fails on the non-zero check by design.
    expect(await drift(pg)).toEqual([]);
    for (const k of ["A", "B"] as const) {
      const pair = await spentPair(pg, ten[k].budget);
      // The flows above wrote entries for this tenant, and the stored total is that month's scan.
      expect(pair, k).toBeDefined();
      expect(pair?.stored, k).toBe(pair?.raw);
      expect(pair?.stored, k).not.toBe("0/1");
    }
  });
});

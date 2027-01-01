// REAL POSTGRES: ADR-004d. An owner settles a held cost and clears a budget
// block. Two orgs, two agents each, a real and a sandbox budget each. The app paths run as
// levyrail_app; a result report runs with the owner's rights, as report_execution_result calls it.
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  SettlementError,
  actionAgents,
  actions,
  apiKeys,
  budgets,
  clearBudgetBlock,
  costReservations,
  heldCosts,
  modelOperations,
  openBudgetBlocks,
  settleUnknown,
  startCall,
  withOrg,
} from "../src/index.js";
import { T0, hex, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
type K = "A" | "B";
type Role = "owner" | "owner2" | "admin" | "approver" | "viewer";

describePg("an owner settles a held cost and clears a block (ADR-004d, real Postgres)", () => {
  let pgx: FreshPostgres;
  const org = {} as Record<K, string>;
  const budget = {} as Record<K, string>;
  const sand = {} as Record<K, string>;
  const wf = {} as Record<K, string>;
  /** A sandbox key of each agent: an action is of the sandbox when its key is. */
  const keys = {} as Record<K, string[]>;
  const agents = {} as Record<K, string[]>;
  const who = {} as Record<K, Record<Role, string>>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      const o = (org[k] = await createOrg(pgx.admin, k));
      wf[k] = await withOrg(pgx.app, o, async (tx) => {
        const t = await tenant(tx, k, 1, o);
        return (await workflow(tx, t, "generation")).id;
      });
      agents[k] = [];
      keys[k] = [];
      for (const name of ["one", "two"]) {
        const [a] = await pgx.admin.insert(actionAgents).values({ orgId: o, name }).returning();
        agents[k].push(a?.id ?? "");
        const [key] = await pgx.admin
          .insert(apiKeys)
          .values({
            orgId: o,
            prefix: `lr_test_own${k.toLowerCase()}0${name}`,
            secretHash: hex(`own-${k}-${name}`),
            scopes: ["actions:write"],
            agentId: a?.id ?? "",
            sandbox: true,
          })
          .returning();
        keys[k].push(key?.id ?? "");
      }
      for (const sandbox of [false, true]) {
        const [b] = await pgx.admin
          .insert(budgets)
          .values({ orgId: o, currency: "USD", limitMicros: 10_000n, sandbox })
          .returning();
        (sandbox ? sand : budget)[k] = b?.id ?? "";
      }
      who[k] = {} as Record<Role, string>;
      for (const r of ["owner", "owner2", "admin", "approver", "viewer"] as const) {
        const [u] = await queryRows<{ id: string }>(
          pgx.admin,
          sql`insert into users (id, org_id, display_name, role)
              values (gen_random_uuid(), ${o}::uuid, ${r}, ${r.replace("2", "")}) returning id`,
        );
        who[k][r] = u?.id ?? "";
      }
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** The PENDING operation of a delegated action of agent `who`, with its hold of `cap`. */
  const act = (k: K, agent: 0 | 1, cap: bigint, sandbox = false) =>
    withOrg(pgx.app, org[k], async (tx) => {
      const key = `own${String(++n)}`;
      const [a] = await tx
        .insert(actions)
        .values({
          orgId: org[k],
          sandbox,
          ...(sandbox ? { apiKeyId: keys[k][agent] ?? "" } : {}),
          type: "http.request",
          agentId: agents[k][agent] ?? "",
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
          orgId: org[k],
          kind: "action",
          actionId: a?.id ?? "",
          currency: "USD",
          costCapMicros: cap,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: org[k],
        budgetId: sandbox ? sand[k] : budget[k],
        operationId: op?.id ?? "",
        amountMicros: cap,
        expiresAt: new Date(Date.now() + HOUR),
      });
      await startCall(tx, op?.id ?? "");
      return op?.id ?? "";
    });
  /** A second operation of the org that holds `id` already, so a report with it stays held. */
  const taken = async (k: K, id: string) => {
    await report(k, await act(k, 1, 1n), [[id, "0"]]);
  };
  /** As report_execution_result calls it: the owner's rights, the tenant of the session. */
  const report = (k: K, op: string, items: [string, string][], db: Db = pgx.admin) =>
    withOrg(db, org[k], (tx) =>
      queryRows(
        tx,
        sql`select * from record_reported_usage(${op}::uuid, ${JSON.stringify(
          items.map(([id, amount]) => ({
            provider: "acme-llm",
            provider_request_id: id,
            amount_micros: amount,
          })),
        )}::jsonb)`,
      ),
    );
  /** A held action of cap `cap` with `m` metered already: one item of its own, one held elsewhere. */
  const held = async (k: K, cap: bigint, m: bigint) => {
    const op = await act(k, 0, cap);
    if (m > 0n) {
      const id = `x${String(++n)}`;
      await taken(k, id);
      await report(k, op, [
        [id, "5"],
        [`own-${id}`, String(m)],
      ]);
    }
    return op;
  };
  const settle = (
    k: K,
    operationId: string,
    decision: "not_charged" | "charged_at_cap",
    userId = who[k].owner,
  ) =>
    withOrg(pgx.app, org[k], (tx) =>
      settleUnknown(tx, { operationId, userId, decision, note: "read on the invoice" }),
    );
  const clear = (k: K, blockId: string, userId = who[k].owner, note = "limit is right") =>
    withOrg(pgx.app, org[k], (tx) => clearBudgetBlock(tx, { blockId, userId, note }));
  const blocks = (k: K) => withOrg(pgx.app, org[k], openBudgetBlocks);
  const codeOf = async (p: Promise<unknown>) => {
    const e: unknown = await p.then(
      () => "no error",
      (x: unknown) => x,
    );
    return e instanceof SettlementError ? e.code : e;
  };
  const state = async (op: string) => {
    const [o] = await queryRows<{ s: string; reason: string; over: boolean; total: string }>(
      pgx.admin,
      sql`select o.cost_status || '/' || r.status as s, o.over_estimate as over,
                 (select e.reason from cost_events e where e.operation_id = o.id order by seq desc limit 1) as reason,
                 (select coalesce(sum(ce.amount_num / ce.amount_den), 0)::bigint::text from cost_entries ce
                   where ce.operation_id = o.id and ce.kind = 'metered') as total
          from model_operations o join cost_reservations r on r.operation_id = o.id where o.id = ${op}`,
    );
    return o;
  };
  const entryCount = async (op: string) =>
    (
      await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*)::text as n from cost_entries where operation_id = ${op}::uuid`,
      )
    )[0]?.n;
  const isBlocked = async (id: string) =>
    (
      await queryRows<{ b: boolean }>(
        pgx.admin,
        sql`select blocked_at is not null as b from budgets where id = ${id}`,
      )
    )[0]?.b;
  const snapshot = async (k: K) =>
    JSON.stringify(
      await queryRows(
        pgx.admin,
        sql`select (select jsonb_agg(to_jsonb(b) order by b.id) from budgets b where b.org_id = ${org[k]}::uuid) as b,
                   (select count(*) from budget_events e where e.org_id = ${org[k]}::uuid) as e,
                   (select count(*) from cost_events e where e.org_id = ${org[k]}::uuid) as c,
                   (select count(*) from cost_entries e where e.org_id = ${org[k]}::uuid) as x`,
      ),
    );
  /** Every open hold and block of the org gone, so that a test starts from an open budget. */
  const reset = async (k: K) => {
    for (const h of await withOrg(pgx.app, org[k], (tx) => heldCosts(tx, { limit: 100 })))
      await settle(k, h.operationId, "not_charged");
    for (const b of await blocks(k)) await clear(k, b.blockId);
    await pgx.admin.execute(
      sql`update budgets set limit_micros = 1000000 where org_id = ${org[k]}::uuid`,
    );
  };

  it("a hold without a report keeps the budget; settled it gives it back, or the budget has spent the cap", async () => {
    const other = await snapshot("B");
    for (const sandbox of [false, true]) {
      const first = await act("A", 0, 10_000n, sandbox);
      await expectDbError(act("A", 1, 1n, sandbox), /budget_exceeded/);
      const list = await withOrg(pgx.app, org.A, (tx) => heldCosts(tx, { limit: 10 }));
      expect(list).toMatchObject([
        {
          operationId: first,
          actionType: "http.request",
          currency: "USD",
          sandbox,
          heldMicros: 10_000n,
          meteredMicros: null,
          reason: "no_cost_reported",
        },
      ]);
      expect(await withOrg(pgx.app, org.B, (tx) => heldCosts(tx, { limit: 10 }))).toEqual([]);
      await settle("A", first, "not_charged");
      expect(await state(first)).toEqual({
        s: "RELEASED/RELEASED",
        reason: "operator_not_charged",
        over: false,
        total: "0",
      });
      const second = await act("A", 1, 10_000n, sandbox);
      await settle("A", second, "charged_at_cap");
      expect((await state(second))?.total).toBe("10000");
      await expectDbError(act("A", 0, 1n, sandbox), /budget_exceeded/);
    }
    expect(await snapshot("B")).toBe(other);
  });

  it("only an owner of the org decides: everybody else is refused and nothing changes", async () => {
    await reset("A");
    const op = await held("A", 100n, 40n);
    await report("A", await act("A", 0, 1n), [[`over${String(++n)}`, "2"]]);
    const [block] = await blocks("A");
    const before = await snapshot("A");
    for (const r of ["admin", "approver", "viewer"] as const) {
      expect(await codeOf(settle("A", op, "not_charged", who.A[r]))).toBe("not_owner");
      expect(await codeOf(clear("A", block?.blockId ?? "", who.A[r]))).toBe("not_owner");
    }
    expect(await codeOf(settle("A", op, "not_charged", who.B.owner))).toBe("operation_not_found");
    expect(await codeOf(settle("B", op, "not_charged"))).toBe("operation_not_found");
    expect(await codeOf(clear("A", block?.blockId ?? "", who.B.owner))).toBe("block_not_found");
    expect(await codeOf(clear("B", block?.blockId ?? ""))).toBe("block_not_found");
    expect(await codeOf(clear("A", crypto.randomUUID()))).toBe("block_not_found");
    expect(await codeOf(clear("A", block?.blockId ?? "", who.A.owner, " \u00a0\n"))).toBe(
      "clear_invalid",
    );
    expect(await snapshot("A")).toBe(before);
    // The app writes no row of the table itself, opens no budget and reads no other org's rows.
    for (const q of [
      sql`insert into budget_events (id, org_id, budget_id, kind, reason) values (gen_random_uuid(), ${org.A}::uuid, ${budget.A}::uuid, 'blocked', 'x')`,
      sql`delete from budget_events`,
      sql`update budgets set blocked_at = null, blocked_reason = null`,
      sql`select block_budget(${budget.A}::uuid, null, 'x')`,
      sql`select require_owner(${org.A}::uuid, ${who.A.owner}::uuid)`,
      sql`select metered_before(${op}::uuid, null)`,
    ])
      await expectDbError(
        withOrg(pgx.app, org.A, (tx) => tx.execute(q)),
        /permission denied/,
      );
    expect(
      await withOrg(pgx.app, org.B, (tx) => queryRows(tx, sql`select id from budget_events`)),
    ).toEqual([]);
    await expectDbError(pgx.admin.execute(sql`update budget_events set note = 'x'`), /append-only/);
    // A block of A that names B's budget, or B's person: refused by the same-org check.
    await expectDbError(
      pgx.admin.execute(
        sql`insert into budget_events (id, org_id, budget_id, kind, reason) values (gen_random_uuid(), ${org.A}::uuid, ${budget.B}::uuid, 'blocked', 'x')`,
      ),
      /./,
    );
  });

  it("a fraction that was metered is summed exactly and shown rounded up", async () => {
    await reset("A");
    const op = await held("A", 100n, 0n);
    for (const [num, den] of [
      [1, 2],
      [7, 4],
    ])
      await replica(sql`insert into cost_entries (id, org_id, operation_id, kind, amount_num, amount_den, currency, source_ref, occurred_at)
        values (gen_random_uuid(), ${org.A}::uuid, ${op}::uuid, 'metered', ${num}, ${den}, 'USD', ${`f${String(den)}`}, now())`);
    const [row] = await withOrg(pgx.app, org.A, (tx) => heldCosts(tx, { limit: 10 }));
    expect(row?.meteredMicros).toBe(3n); // 2.25
  });

  it("an open execution is not listed and cannot be settled", async () => {
    await reset("A");
    const op = await act("A", 0, 100n);
    await replica(sql`update actions set execution_status = 'DISPATCHING' where id =
      (select action_id from model_operations where id = ${op}::uuid)`);
    expect(await withOrg(pgx.app, org.A, (tx) => heldCosts(tx, { limit: 10 }))).toEqual([]);
    expect(await codeOf(settle("A", op, "not_charged"))).toBe("outcome_not_unknown");
    await replica(sql`update actions set execution_status = 'UNKNOWN' where id =
      (select action_id from model_operations where id = ${op}::uuid)`);
    await settle("A", op, "not_charged");
  });

  it.each([
    ["not_charged", 0n, "RELEASED", "operator_not_charged", "0"],
    ["not_charged", 40n, "METERED", "operator_rest_not_charged", "40"],
    ["charged_at_cap", 0n, "METERED", "operator_charged_at_cap", "100"],
    ["charged_at_cap", 40n, "METERED", "operator_charged_at_cap", "100"],
    ["charged_at_cap", 100n, "METERED", "operator_charged_at_cap", "100"],
  ] as const)(
    "%s with %s metered already: %s at the exact amount",
    async (decision, m, s, reason, total) => {
      await reset("A");
      const op = await held("A", 100n, m);
      if (m > 0n)
        expect(
          (await withOrg(pgx.app, org.A, (tx) => heldCosts(tx, { limit: 10 }))).map((h) => [
            h.meteredMicros,
            h.reason,
          ]),
        ).toEqual([[m, "usage_held_elsewhere"]]);
      await settle("A", op, decision);
      expect(await state(op)).toEqual({ s: `${s}/${s}`, reason, over: false, total });
      // Decided once: the other decision, the same one and a late report change nothing.
      const entries = await entryCount(op);
      for (const d of ["not_charged", "charged_at_cap"] as const)
        expect(await codeOf(settle("A", op, d))).toBe("hold_not_pending");
      await report("A", op, [[`late${String(++n)}`, "7"]]).catch(() => undefined);
      expect(await state(op)).toEqual({ s: `${s}/${s}`, reason, over: false, total });
      expect(await entryCount(op)).toBe(entries);
    },
  );

  it.each(["not_charged", "charged_at_cap"] as const)(
    "%s with more metered than the hold: that amount stays, over_estimate is set, a cleared budget stays clear",
    async (decision) => {
      await reset("A");
      const op = await held("A", 100n, 900n);
      expect(await isBlocked(budget.A)).toBe(true);
      const [b, ...more] = await blocks("A");
      expect(more).toEqual([]);
      expect(b).toMatchObject({
        operationId: op,
        reason: "overage",
        currency: "USD",
        sandbox: false,
      });
      await clear("A", b?.blockId ?? "");
      await settle("A", op, decision);
      expect(await state(op)).toMatchObject({ s: "METERED/METERED", over: true, total: "900" });
      expect(await isBlocked(budget.A)).toBe(false);
      expect(await blocks("A")).toEqual([]);
    },
  );

  it("two overages make two blocks: the budget opens with the last clearing, and a later one blocks again", async () => {
    await reset("A");
    const ops = [await act("A", 0, 10n), await act("A", 1, 10n), await act("A", 0, 10n)];
    for (const op of ops.slice(0, 2)) await report("A", op, [[`o${String(++n)}`, "11"]]);
    const two = await blocks("A");
    expect(two.map((x) => x.operationId)).toEqual(ops.slice(0, 2));
    const first = await clear("A", two[0]?.blockId ?? "");
    expect(first).toMatchObject({
      clearedByUserId: who.A.owner,
      note: "limit is right",
      budgetOpen: false,
    });
    await expectDbError(act("A", 0, 1n), /budget_blocked/);
    // A second clearing of the same block, by another owner, is the stored one.
    expect(await clear("A", two[0]?.blockId ?? "", who.A.owner2, "again")).toEqual(first);
    expect(await clear("A", two[1]?.blockId ?? "")).toMatchObject({ budgetOpen: true });
    await act("A", 0, 1n);
    await report("A", ops[2] ?? "", [[`o${String(++n)}`, "11"]]);
    expect(await isBlocked(budget.A)).toBe(true);
    // The old clearing says how the budget is now; it does not open the new block.
    expect(await clear("A", two[1]?.blockId ?? "")).toMatchObject({ budgetOpen: false });
    expect(await isBlocked(budget.A)).toBe(true);
    expect(await blocks("A")).toHaveLength(1);
  });

  it("a budget that was blocked before the migration can be cleared", async () => {
    await reset("B");
    // As an older body wrote it: the mark alone, before the trigger was there.
    await replica(
      sql`update budgets set blocked_at = now(), blocked_reason = 'overage' where id = ${sand.B}::uuid`,
    );
    expect(await blocks("B")).toEqual([]);
    // The migration's own statement, read from its file.
    const file = readFileSync(
      new URL("../drizzle/0223_owner_settles.sql", import.meta.url),
      "utf8",
    );
    const seed = file
      .split("--> statement-breakpoint")
      .find((x) => /INSERT INTO "budget_events"[^;]*FROM "budgets"/.test(x));
    await pgx.admin.execute(sql.raw(seed ?? "select 1/0"));
    const [b] = await blocks("B");
    expect(b).toMatchObject({
      operationId: null,
      actionId: null,
      sandbox: true,
      reason: "overage",
    });
    expect(await clear("B", b?.blockId ?? "")).toMatchObject({ budgetOpen: true });
    expect(await isBlocked(sand.B)).toBe(false);
  });

  it("a mark without its block, from an older body that waited for the migration, still gets one to clear", async () => {
    await reset("B");
    await pgx.admin.execute(
      sql`update budgets set blocked_at = now(), blocked_reason = 'overage' where id = ${budget.B}::uuid`,
    );
    const [b, ...more] = await blocks("B");
    expect(more).toEqual([]);
    expect(b).toMatchObject({ operationId: null, sandbox: false, reason: "overage" });
    expect(await clear("B", b?.blockId ?? "")).toMatchObject({ budgetOpen: true });
  });

  it("a mark taken away by hand ends its blocks; the next block is a new one, with its own cause", async () => {
    await reset("A");
    const [x, y] = [await act("A", 0, 10n), await act("A", 1, 10n)];
    await report("A", x, [[`h${String(++n)}`, "11"]]);
    const [first] = await blocks("A");
    const mark = (at: string) =>
      pgx.admin.execute(
        sql`update budgets set blocked_at = ${sql.raw(at)}, blocked_reason = ${at === "null" ? null : "manual"}
             where id = ${budget.A}::uuid`,
      );
    await mark("null");
    expect(await blocks("A")).toEqual([]);
    await mark("now()");
    const second = await blocks("A");
    expect(second.map((b) => [b.reason, b.operationId])).toEqual([["manual", null]]);
    expect(second[0]?.blockId).not.toBe(first?.blockId);
    await mark("null");
    await report("A", y, [[`h${String(++n)}`, "11"]]);
    const third = await blocks("A");
    expect(third.map((b) => [b.reason, b.operationId])).toEqual([["overage", y]]);
    expect((await clear("A", third[0]?.blockId ?? "")).budgetOpen).toBe(true);
    expect(await isBlocked(budget.A)).toBe(false);
  });

  it("fractions stay exact: 1/3, 1/2 and 1/2 metered, the rest is 296/3", async () => {
    await reset("A");
    const op = await act("A", 0, 100n);
    for (const [i, den] of [3, 2, 2].entries())
      await pgx.admin.execute(
        sql`insert into cost_entries (id, org_id, operation_id, kind, amount_num, amount_den, currency, source_ref, occurred_at)
            values (gen_random_uuid(), ${org.A}::uuid, ${op}::uuid, 'metered', 1, ${den}, 'USD', ${`part:${String(i)}`}, now())`,
      );
    await settle("A", op, "charged_at_cap");
    expect(
      await queryRows(
        pgx.admin,
        sql`select amount_num::text as num, amount_den::text as den from cost_entries
            where operation_id = ${op}::uuid and source_ref like 'operator:%'`,
      ),
    ).toEqual([{ num: "296", den: "3" }]);
  });

  it("a held generation step is listed and settled after its hour, not before", async () => {
    await reset("A");
    const op = await withOrg(pgx.app, org.A, async (tx) => {
      const [o] = await tx
        .insert(modelOperations)
        .values({
          orgId: org.A,
          workflowId: wf.A,
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          maxInputTokens: 1_000_000,
          maxOutputTokens: 4_000,
          costCapMicros: 510_000n,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: org.A,
        budgetId: budget.A,
        operationId: o?.id ?? "",
        amountMicros: 510_000n,
        expiresAt: new Date(Date.now() + HOUR),
      });
      await startCall(tx, o?.id ?? "");
      return o?.id ?? "";
    });
    expect(await codeOf(settle("A", op, "charged_at_cap"))).toBe("outcome_not_unknown");
    expect(await withOrg(pgx.app, org.A, (tx) => heldCosts(tx, { limit: 10 }))).toEqual([]);
    await replica(
      sql`update cost_events set recorded_at = recorded_at - interval '61 minutes' where operation_id = ${op}::uuid`,
    );
    expect(
      (await withOrg(pgx.app, org.A, (tx) => heldCosts(tx, { limit: 10 }))).map((h) => [
        h.operationId,
        h.actionId,
      ]),
    ).toEqual([[op, null]]);
    await settle("A", op, "charged_at_cap");
    expect((await state(op))?.total).toBe("510000");
  });

  it("the list pages without a gap or a repeat", async () => {
    await reset("A");
    const ops: string[] = [];
    for (let i = 0; i < 5; i++) ops.push(await act("A", (i % 2) as 0 | 1, 10n));
    const seen: string[] = [];
    let after: { since: string; operationId: string } | undefined;
    for (let i = 0; i < 4; i++) {
      const page = await withOrg(pgx.app, org.A, (tx) => heldCosts(tx, { limit: 2, after }));
      seen.push(...page.map((h) => h.operationId));
      after = page.at(-1) ?? after;
    }
    expect(seen).toEqual(ops);
  });

  it("two owners at once with different decisions: one wins; a settlement and a late report: one cost", async () => {
    await reset("A");
    for (let i = 0; i < 6; i++) {
      const op = await act("A", 0, 100n);
      const r = await Promise.all([
        codeOf(settle("A", op, "not_charged")),
        codeOf(settle("A", op, "charged_at_cap", who.A.owner2)),
      ]);
      expect(r.toSorted()).toEqual(["hold_not_pending", "no error"]);
      const s = await state(op);
      expect(s?.total).toBe(r[0] === "no error" ? "0" : "100");

      const late = await act("A", 1, 100n);
      const [a] = await Promise.all([
        codeOf(settle("A", late, "charged_at_cap")),
        report("A", late, [[`race${String(++n)}`, "30"]]).catch(() => undefined),
      ]);
      expect((await state(late))?.total).toBe(a === "no error" ? "100" : "30");
    }
  });

  it("a failed event leaves the state as it was", async () => {
    await reset("A");
    const over = await act("A", 0, 10n);
    await pgx.admin.execute(
      sql.raw(`create function fail_budget_event() returns trigger language plpgsql as $$
        begin raise exception 'no event'; end $$;
        create trigger aa_fail before insert on budget_events for each row execute function fail_budget_event()`),
    );
    const before = await snapshot("A");
    await expectDbError(report("A", over, [[`f${String(++n)}`, "11"]]), /no event/);
    expect(await snapshot("A")).toBe(before);
    await pgx.admin.execute(sql`alter table budget_events disable trigger aa_fail`);
    await report("A", over, [[`f${String(++n)}`, "11"]]);
    await pgx.admin.execute(sql`alter table budget_events enable trigger aa_fail`);
    const [b] = await blocks("A");
    await expectDbError(clear("A", b?.blockId ?? ""), /no event/);
    expect(await isBlocked(budget.A)).toBe(true);
    await pgx.admin.execute(sql`drop trigger aa_fail on budget_events`);
    await clear("A", b?.blockId ?? "");
  });

  // Last: org B is erased.
  it("an erasure turns the note into its tombstone, and a clearing after it stores no words", async () => {
    await reset("B");
    // Both before the first report: a blocked budget takes no new hold.
    const ops = [await act("B", 0, 1n), await act("B", 1, 1n)];
    for (const op of ops) await report("B", op, [[`e${String(++n)}`, "2"]]);
    const [one, two] = await blocks("B");
    await clear("B", one?.blockId ?? "", who.B.owner, "a name of a customer");
    await pgx.admin.execute(
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), 'gone@example.test') returning id),
               r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                     select gen_random_uuid(), p.id, array[${org.B}::uuid], ${"ef".repeat(32)}, 'op', 'asked', '{}'::jsonb
                       from p returning id)
          insert into org_content_erasures (org_id, erased_at, erasure_request_id)
          select ${org.B}::uuid, now(), r.id from r`,
    );
    const notes = async () =>
      (
        await queryRows<{ note: string }>(
          pgx.admin,
          sql`select distinct note from budget_events where org_id = ${org.B}::uuid and kind = 'cleared'`,
        )
      ).map((x) => x.note);
    expect(await notes()).toContain("a name of a customer");
    await pgx.admin.execute(sql`select * from erasure_redact(${org.B}::uuid)`);
    expect(await notes()).toEqual(["erased"]);
    await clear("B", two?.blockId ?? "", who.B.owner, "another name");
    expect(await notes()).toEqual(["erased"]);
    expect(await blocks("B")).toEqual([]);
  });

  /** A write of the fixture past the triggers, in one transaction of the table owner. */
  const replica = (q: ReturnType<typeof sql>) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(q);
    });
});

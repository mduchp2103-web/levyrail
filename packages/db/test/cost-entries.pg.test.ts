// REAL POSTGRES: migration 0022 (LEV-004b-2, ADR-004b §1, §3) under role levyrail_app. Two
// tenants, each with its own site, workflows, budget and operations. Usage and entries are
// written by the owner role here: the app's write paths come with 0023.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  budgets,
  costEntries,
  costEvents,
  costReservations,
  modelOperations,
  usageRecords,
  withOrg,
} from "../src/index.js";
import { type Tenant, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
const HOLD = 510_000n;
const HOUR = 3_600_000;
type K = "A" | "B";

describePg("usage records, cost entries and their evidence (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { budget: string; wf: string[] }>;
  const used = { A: 0, B: 0 };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 32, org));
      const wf: string[] = [];
      for (let i = 0; i < 32; i++)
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

  /** A reserved operation of tenant k, started (PENDING) by the owner as 0022 will. */
  async function pending(k: K): Promise<string> {
    const t = ten[k];
    const op = await withOrg(app, t.org, async (tx) => {
      const [o] = await tx
        .insert(modelOperations)
        .values({
          orgId: t.org,
          workflowId: t.wf[used[k]++] ?? "",
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          maxInputTokens: 1_000_000,
          maxOutputTokens: 4_000,
          costCapMicros: HOLD,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: t.org,
        budgetId: t.budget,
        operationId: o?.id ?? "",
        amountMicros: HOLD,
        expiresAt: new Date(Date.now() + HOUR),
      });
      return o?.id ?? "";
    });
    await event(k, op, "RESERVED", "PENDING");
    return op;
  }
  const event = (
    k: K,
    op: string,
    from: string,
    to: string,
    over: Record<string, unknown> = {},
    tx: Db = pgx.admin,
  ) =>
    tx.insert(costEvents).values({
      orgId: ten[k].org,
      operationId: op,
      fromStatus: from,
      toStatus: to,
      occurredAt: new Date(),
      ...over,
    });
  const entry = (k: K, op: string, over: Record<string, unknown> = {}, tx: Db = pgx.admin) =>
    tx.insert(costEntries).values({
      orgId: ten[k].org,
      operationId: op,
      kind: "metered",
      amountNum: 8_341n,
      amountDen: 1n,
      currency: "USD",
      sourceRef: `usage:${op}`,
      occurredAt: new Date(),
      ...over,
    });
  const usage = (k: K, op: string, requestId: string) =>
    pgx.admin.insert(usageRecords).values({
      orgId: ten[k].org,
      operationId: op,
      provider: "anthropic",
      providerRequestId: requestId,
      inputTokens: 1_000,
      outputTokens: 2_000,
    });
  const statusOf = async (op: string) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select status as s from cost_reservations where operation_id = ${op}`,
      )
    )[0]?.s;

  it("each tenant reads only its own usage and entries; the app writes neither", async () => {
    const ops = { A: await pending("A"), B: await pending("B") };
    for (const k of ["A", "B"] as const) {
      await usage(k, ops[k], `req_${k}`);
      await entry(k, ops[k]);
    }
    for (const k of ["A", "B"] as const) {
      const seen = await withOrg(app, ten[k].org, async (tx) => ({
        u: (await tx.select().from(usageRecords)).map((r) => r.orgId),
        e: (await tx.select().from(costEntries)).map((r) => r.orgId),
      }));
      expect(new Set([...seen.u, ...seen.e])).toEqual(new Set([ten[k].org]));
    }
    for (const q of [
      sql`insert into cost_entries (id, org_id, operation_id, kind, amount_num, amount_den,
            currency, source_ref, occurred_at)
          values (gen_random_uuid(), ${ten.A.org}, ${ops.A}, 'adjustment', 1, 1, 'USD', 'x', now())`,
      sql`update cost_entries set amount_num = 0 where operation_id = ${ops.A}`,
      sql`delete from usage_records where operation_id = ${ops.A}`,
    ])
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.execute(q)),
        /permission denied/,
      );
  });

  it("usage once per provider request id; rows are append-only, even for the owner", async () => {
    const [a, b] = [await pending("A"), await pending("B")];
    await usage("A", a, "req_once");
    await expectDbError(usage("B", b, "req_once"), /usage_records_provider_request_key/);
    await expectDbError(usage("A", a, "req_other"), /usage_records_operation_key/);
    await entry("A", a);
    await expectDbError(entry("A", a), /cost_entries_operation_kind_source_key/);
    for (const q of [
      sql`update usage_records set input_tokens = 0 where operation_id = ${a}`,
      sql`delete from cost_entries where operation_id = ${a}`,
      sql`truncate usage_records`,
      sql`truncate cost_entries`,
    ])
      await expectDbError(pgx.admin.execute(q), /append-only|not allowed|cannot/i);
  });

  it("entries are exact, reduced, in the price currency; another tenant's operation is refused", async () => {
    const a = await pending("A");
    for (const over of [
      { amountDen: 0n },
      { amountNum: 2n, amountDen: 4n },
      { amountNum: 1n, amountDen: -3n },
      { currency: "EUR" },
      { kind: "reconciled" }, // without a level
      { kind: "metered", level: "day" },
      { kind: "refund" },
      { sourceRef: "" },
    ])
      await expectDbError(entry("A", a, over), /check constraint|currency|violates/);
    await entry("A", a, { amountNum: 1n, amountDen: 10n, sourceRef: "fraction" });
    await expectDbError(entry("B", a), /cross-tenant reference/);
  });

  it("METERED needs a metered entry, RECONCILED a reconciled one, in the same transaction", async () => {
    const a = await pending("A");
    await expectDbError(event("A", a, "PENDING", "METERED"), /not allowed/);
    await pgx.admin.transaction(async (tx) => {
      const [u] = await tx
        .insert(usageRecords)
        .values({
          orgId: ten.A.org,
          operationId: a,
          provider: "anthropic",
          providerRequestId: `req_meter_${a}`,
          inputTokens: 1_000,
          outputTokens: 2_000,
        })
        .returning();
      await entry("A", a, { sourceRef: `usage:${u?.id ?? ""}` }, tx);
      await event("A", a, "PENDING", "METERED", {}, tx);
    });
    await expectDbError(event("A", a, "METERED", "RECONCILED"), /not allowed/);
    await pgx.admin.transaction(async (tx) => {
      await entry("A", a, { kind: "reconciled", level: "day", sourceRef: "bill:1" }, tx);
      await event("A", a, "METERED", "RECONCILED", {}, tx);
    });
    expect(await statusOf(a)).toBe("RECONCILED");
    // An entry of another operation is no evidence.
    const b = await pending("A");
    await expectDbError(event("A", b, "PENDING", "METERED"), /not allowed/);
  });

  it("only a user of the operation's org settles an unknown outcome, with a note", async () => {
    const a = await pending("A");
    const settle = (over: Record<string, unknown>) =>
      event("A", a, "PENDING", "RELEASED", { reason: "operator_not_charged", ...over });
    await expectDbError(settle({ data: { note: "checked console" } }), /not allowed/); // system
    await expectDbError(
      settle({ actorKind: "user", actorUserId: ten.A.user, data: {} }),
      /not allowed/,
    );
    await expectDbError(
      settle({ actorKind: "user", actorUserId: ten.B.user, data: { note: "x" } }),
      /not allowed|cross-tenant reference/,
    );
    await expectDbError(
      settle({ actorKind: "user", data: { note: "x" } }),
      /cost_events_actor_user|not allowed/,
    );
    await expectDbError(
      event("A", a, "PENDING", "RELEASED", {
        reason: "provider_rejected",
        actorKind: "user",
        actorUserId: ten.A.user,
        data: { http_status: 400, error_class: "invalid_request" },
      }),
      /not allowed/,
    );
    await settle({
      actorKind: "user",
      actorUserId: ten.A.user,
      data: { note: "no charge in console" },
    });
    expect(await statusOf(a)).toBe("RELEASED");
  });

  // Independent review of 0022 at 13d5854.
  it("evidence is written in the same transaction, while the operation is in the right state", async () => {
    const a = await pending("A");
    await entry("A", a); // committed before the event: no longer evidence
    await expectDbError(event("A", a, "PENDING", "METERED"), /not allowed/);
    // A metered entry on a RESERVED operation, a reconciled one on a PENDING operation: refused.
    const r = await withOrg(app, ten.A.org, async (tx) => {
      const [o] = await tx
        .insert(modelOperations)
        .values({
          orgId: ten.A.org,
          workflowId: ten.A.wf[used.A++] ?? "",
          provider: "anthropic",
          model: "claude-haiku-5-5",
          priceVersionId: PRICE,
          maxInputTokens: 1_000_000,
          maxOutputTokens: 4_000,
          costCapMicros: HOLD,
        })
        .returning();
      await tx.insert(costReservations).values({
        orgId: ten.A.org,
        budgetId: ten.A.budget,
        operationId: o?.id ?? "",
        amountMicros: HOLD,
        expiresAt: new Date(Date.now() + HOUR),
      });
      return o?.id ?? "";
    });
    await expectDbError(entry("A", r, { sourceRef: "early" }), /does not fit/);
    const p = await pending("A");
    await expectDbError(
      entry("A", p, { kind: "reconciled", level: "day", sourceRef: "bill:early" }),
      /does not fit/,
    );
  });

  it("only the operation's own org settles; a user actor only on operator transitions", async () => {
    const parent = await createOrg(pgx.admin, "Agency", "platform");
    await pgx.admin.execute(
      sql`update organizations set parent_org_id = ${parent} where id = ${ten.B.org}`,
    );
    const [agencyUser] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into users (id, org_id, display_name) values (gen_random_uuid(), ${parent}, 'Agency')
          returning id`,
    );
    const b = await pending("B");
    await expectDbError(
      event("B", b, "PENDING", "RELEASED", {
        reason: "operator_not_charged",
        actorKind: "user",
        actorUserId: agencyUser?.id,
        data: { note: "agency says no charge" },
      }),
      /not allowed/,
    );
    const asUser = { actorKind: "user", actorUserId: ten.A.user };
    const r = await pending("A");
    for (const [from, to, over] of [
      ["PENDING", "RELEASED", { reason: "cancelled" }],
      ["PENDING", "RECONCILED", {}],
    ] as const)
      await expectDbError(event("A", r, from, to, { ...asUser, ...over }), /not allowed/);
    // Blank or non-string notes: Unicode spaces, an object.
    for (const note of ["\u00a0\u3000", { x: 1 }])
      await expectDbError(
        event("A", r, "PENDING", "RELEASED", {
          ...asUser,
          reason: "operator_not_charged",
          data: { note },
        }),
        /not allowed/,
      );
  });

  it("zero is 0/1; usage matches the operation's provider and needs a request id", async () => {
    const a = await pending("A");
    for (const over of [
      { amountNum: 0n, amountDen: 5n },
      { amountNum: 3n, amountDen: 0n },
      { amountNum: 2n ** 63n, amountDen: 1n }, // beyond bigint (ADR-004a §7)
      { amountNum: 1n, amountDen: 2n ** 63n + 1n },
    ])
      await expectDbError(
        entry("A", a, { kind: "adjustment", sourceRef: "z", ...over }),
        /check constraint/,
      );
    await entry("A", a, { kind: "adjustment", amountNum: 0n, amountDen: 1n, sourceRef: "zero" });
    await expectDbError(
      pgx.admin.insert(usageRecords).values({
        orgId: ten.A.org,
        operationId: a,
        provider: "other",
        providerRequestId: "req_p",
        inputTokens: 1,
        outputTokens: 1,
      }),
      /same provider/,
    );
    await expectDbError(usage("A", a, "  "), /usage_records_tokens/);
  });

  // Codex review of #162 at 2e88b7b.
  it("system metering needs its usage record and the entry sourced to it, both of this transaction", async () => {
    const a = await pending("A");
    const usageIn = (tx: Db, id: string) =>
      tx
        .insert(usageRecords)
        .values({
          orgId: ten.A.org,
          operationId: a,
          provider: "anthropic",
          providerRequestId: id,
          inputTokens: 1_000,
          outputTokens: 2_000,
        })
        .returning();
    // Usage committed by an earlier transaction: not evidence for a later one.
    const [early] = await usageIn(pgx.admin, "req_early");
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await entry("A", a, { sourceRef: `usage:${early?.id ?? ""}` }, tx);
        await event("A", a, "PENDING", "METERED", {}, tx);
      }),
      /not allowed/,
    );
    // An entry not sourced to the usage record: refused.
    const b = await pending("A");
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.insert(usageRecords).values({
          orgId: ten.A.org,
          operationId: b,
          provider: "anthropic",
          providerRequestId: "req_b",
          inputTokens: 1,
          outputTokens: 1,
        });
        await entry("A", b, { sourceRef: "usage:someone-else" }, tx);
        await event("A", b, "PENDING", "METERED", {}, tx);
      }),
      /not allowed/,
    );
  });

  it("an operator charges an unknown call only at its exact cap, with a note, sourced to the decision", async () => {
    const charge = async (
      op: string,
      over: { amount?: bigint; reason?: string; note?: unknown; source?: string },
    ) =>
      pgx.admin.transaction(async (tx) => {
        const id = crypto.randomUUID();
        await entry(
          "A",
          op,
          {
            amountNum: over.amount ?? HOLD,
            amountDen: 1n,
            sourceRef: over.source ?? `operator:${id}`,
          },
          tx,
        );
        await event(
          "A",
          op,
          "PENDING",
          "METERED",
          {
            id,
            actorKind: "user",
            actorUserId: ten.A.user,
            reason: over.reason ?? "operator_charged_at_cap",
            data: { note: over.note ?? "console shows a charge" },
          },
          tx,
        );
      });
    for (const over of [
      { amount: HOLD - 1n },
      { reason: "operator_not_charged" },
      { note: "  " },
      { source: "operator:another-decision" },
    ]) {
      const op = await pending("A");
      await expectDbError(charge(op, over), /not allowed/);
    }
    const ok = await pending("A");
    await charge(ok, {});
    expect(await statusOf(ok)).toBe("METERED");
  });
});

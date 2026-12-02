// REAL POSTGRES: migration 0044 (issue #283; docs/api-spec-v1.md §4.9). The level of a
// reconciled cost entry is a bounded token. Two tenants, each with its own site, workflows,
// budget and operations; entries are written by the owner role (no write path sets a level yet).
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

describePg("cost_entries.level is the receipt contract's token (0044, real Postgres)", () => {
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

  /** An operation of tenant k that is METERED: a reconciled entry fits it. */
  async function metered(k: K): Promise<string> {
    const op = await pending(k);
    await pgx.admin.transaction(async (tx) => {
      const [u] = await tx
        .insert(usageRecords)
        .values({
          orgId: ten[k].org,
          operationId: op,
          provider: "anthropic",
          providerRequestId: `req_${op}`,
          inputTokens: 1_000,
          outputTokens: 2_000,
        })
        .returning();
      await entry(k, op, { sourceRef: `usage:${u?.id ?? ""}` }, tx);
      await event(k, op, "PENDING", "METERED", {}, tx);
    });
    return op;
  }
  const reconciled = (k: K, op: string, level: string, n: number) =>
    entry(k, op, { kind: "reconciled", level, sourceRef: `bill:${String(n)}` });

  it("accepts the contract's tokens and refuses every other shape, for both tenants", async () => {
    let n = 0;
    for (const k of ["A", "B"] as const) {
      const op = await metered(k);
      for (const level of ["project_period", "org.month", "P1", "day", "a", `a${"-".repeat(63)}`])
        await reconciled(k, op, level, n++);
      // The new constraint alone refuses these; the older text check lets them through.
      for (const level of [
        "a b",
        "-x",
        ".x",
        "_x",
        "a\nb",
        "a\n",
        "a\t",
        "é",
        "١", // an Arabic-Indic digit is not 0-9
        "ａ", // a fullwidth letter is not a-z
        "a/b",
        `a${"b".repeat(64)}`, // 65 characters
      ])
        await expectDbError(reconciled(k, op, level, n++), /cost_entries_level_shape/);
      // Empty and blank were already refused by the older text check.
      for (const level of ["", " "])
        await expectDbError(
          reconciled(k, op, level, n++),
          /cost_entries_level_shape|cost_entries_text/,
        );
      const stored = await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from cost_entries where operation_id = ${op} and level is not null`,
      );
      expect(stored[0]?.n).toBe(6);
    }
  });

  it("a level is still for reconciled entries only, and a metered entry needs none", async () => {
    const op = await pending("A");
    await expectDbError(entry("A", op, { level: "day" }), /"cost_entries_level"/);
    await entry("A", op);
    // The tenant role reads its own entry's level and never the other tenant's.
    const b = await metered("B");
    await reconciled("B", b, "only.b", 999);
    const seen = await withOrg(app, ten.A.org, (tx) =>
      queryRows<{ level: string | null }>(tx, sql`select level from cost_entries`),
    );
    expect(seen.map((r) => r.level)).not.toContain("only.b");
    const seenByB = await withOrg(app, ten.B.org, (tx) =>
      queryRows<{ level: string | null }>(tx, sql`select level from cost_entries`),
    );
    expect(seenByB.map((r) => r.level)).toContain("only.b");
  });
});

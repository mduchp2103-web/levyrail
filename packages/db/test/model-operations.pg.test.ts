// REAL POSTGRES: migration 0018 (LEV-004b-1b, ADR-004a §2, §6) under role levyrail_app. Two
// tenants, each with its own site and workflows. The app only reads operations here: it gets
// INSERT together with reservations and the reserve step (0019). Rows are written by the owner
// role, through the same triggers, in transactions that roll back after their checks: from 0019
// on, an operation without its reservation cannot commit.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, modelOperations, withOrg } from "../src/index.js";
import { type Tenant, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";
/** ADR-004a §6: 1 000 000 input tokens at the > 100K tier (0.50/MTok) + 4 000 output at 2.50/MTok. */
const HAIKU_HOLD = 510_000n;
type K = "A" | "B";

describePg("model operations (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { wf: string[] }>;
  const used = { A: 0, B: 0 };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      const t = await withOrg(app, org, (tx) => tenant(tx, k, 16, org));
      const wf: string[] = [];
      for (let i = 0; i < 16; i++)
        wf.push((await withOrg(app, org, (tx) => workflow(tx, t, `w${String(i)}`))).id);
      ten[k] = { ...t, wf };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const opValues = (k: K, over: Record<string, unknown> = {}) => ({
    orgId: ten[k].org,
    workflowId: ten[k].wf[used[k]++] ?? "",
    provider: "anthropic",
    model: "claude-haiku-5-5",
    priceVersionId: PRICE,
    maxInputTokens: 1_000_000,
    maxOutputTokens: 4_000,
    costCapMicros: HAIKU_HOLD,
    ...over,
  });
  class Rollback extends Error {}
  /** Runs fn in an owner transaction that always rolls back (fn's own errors propagate). */
  const rolledBack = async (fn: (tx: Db) => Promise<void>) => {
    try {
      await pgx.admin.transaction(async (tx) => {
        await fn(tx);
        throw new Rollback();
      });
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
  };
  const insertOp = (k: K, over: Record<string, unknown> = {}, tx: Db = pgx.admin) =>
    tx.insert(modelOperations).values(opValues(k, over)).returning();
  /** An insert that must succeed; the row is checked inside and rolled back. */
  const accepted = (
    k: K,
    over: Record<string, unknown>,
    check: (id: string, tx: Db) => Promise<void>,
  ) =>
    rolledBack(async (tx) => {
      const [op] = await insertOp(k, over, tx);
      await check(op?.id ?? "", tx);
    });
  const refused = (k: K, over: Record<string, unknown>) =>
    rolledBack((tx) => insertOp(k, over, tx).then(() => undefined));

  it("each tenant reads only its own operations; the app cannot write them", async () => {
    await rolledBack(async (tx) => {
      await insertOp("A", {}, tx);
      await insertOp("B", {}, tx);
      await tx.execute(sql`set local role levyrail_app`);
      for (const k of ["A", "B"] as const) {
        await tx.execute(sql`select set_config('app.org_id', ${ten[k].org}, true)`);
        const seen = await tx.select().from(modelOperations);
        expect(seen.length).toBeGreaterThan(0);
        expect(new Set(seen.map((r) => r.orgId))).toEqual(new Set([ten[k].org]));
      }
    });
    const asApp = (q: ReturnType<typeof sql>) => withOrg(app, ten.A.org, (tx) => tx.execute(q));
    const any = "01900000-0000-7000-8000-000000000000";
    // No operation without its hold: no INSERT grant here; from 0019 on, the grant comes with the
    // reserve step and an operation alone fails at commit.
    await expectDbError(
      asApp(sql`insert into model_operations (id, org_id, workflow_id, provider, model,
            price_version_id, max_input_tokens, max_output_tokens, cost_cap_micros)
          values (gen_random_uuid(), ${ten.A.org}, ${ten.A.wf[15] ?? ""}, 'anthropic',
            'claude-haiku-5-5', ${PRICE}, 1000000, 4000, 510000)`),
      /permission denied|has no reservation/,
    );
    for (const q of [
      sql`update model_operations set cost_status = 'METERED' where id = ${any}`,
      sql`delete from model_operations where id = ${any}`,
      sql`insert into model_limits (provider, model, context_window_tokens, max_output_tokens,
            source_url, checked_at) values ('anthropic', 'x', 1, 1, 'https://x', now())`,
    ])
      await expectDbError(asApp(q), /permission denied/);
  });

  it("a workflow of another tenant is refused", async () => {
    await expectDbError(
      insertOp("A", { workflowId: ten.B.wf[15] ?? "" }),
      /cross-tenant reference/,
    );
  });

  it("the cap covers the documented ceiling, never caller-supplied smaller limits", async () => {
    await accepted("A", {}, async (id, tx) => {
      const [row] = await queryRows<{ cap: string }>(
        tx,
        sql`select cost_cap_micros::text as cap from model_operations where id = ${id}`,
      );
      expect(row?.cap).toBe(String(HAIKU_HOLD));
    });
    // Understated input (the cap 2 100 would cover 1 000 + 4 000 tokens at the low tier).
    await expectDbError(
      refused("A", { maxInputTokens: 1_000, costCapMicros: 2_100n }),
      /documented ceiling/,
    );
    await expectDbError(refused("A", { maxOutputTokens: 128_001 }), /documented ceiling/);
    await expectDbError(refused("A", { costCapMicros: HAIKU_HOLD - 1n }), /below the price/);
    await expectDbError(
      refused("A", { maxInputTokens: 0 }),
      /model_operations_sizes|documented ceiling/,
    );
    await expectDbError(refused("A", { model: "claude-opus-5-5" }), /price version is for another/);
    await accepted("A", { costCapMicros: HAIKU_HOLD + 1n }, () => Promise.resolve()); // ≥, never =
    for (const bad of ["'NaN'", "510000.5", "-1", "'Infinity'"])
      await expectDbError(
        pgx.admin.execute(
          sql`insert into model_operations (id, org_id, workflow_id, provider, model,
                price_version_id, max_input_tokens, max_output_tokens, cost_cap_micros)
              values (gen_random_uuid(), ${ten.A.org}, ${ten.A.wf[14] ?? ""}, 'anthropic',
                'claude-haiku-5-5', ${PRICE}, 1000000, 4000, ${sql.raw(bad)}::numeric)`,
        ),
        /check constraint|below the price/,
      );
  });

  it("only the current price version; rows start clean, stamped by the database", async () => {
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`insert into price_versions (id, provider, model, currency, effective_from,
          source_url, checked_at, checked_by)
        values ('anthropic/claude-haiku-5-5/2099-01-01', 'anthropic', 'claude-haiku-5-5', 'USD',
          '2099-01-01T00:00:00Z', 'https://example.com/p', now(), 'test')`);
      await tx.execute(sql`insert into price_tiers (id, price_version_id, max_prompt_tokens,
          input_micros_per_mtok, output_micros_per_mtok)
        values (gen_random_uuid(), 'anthropic/claude-haiku-5-5/2099-01-01', null, 1, 1)`);
    });
    await expectDbError(
      refused("B", { priceVersionId: "anthropic/claude-haiku-5-5/2099-01-01" }),
      /not the current one/,
    );
    for (const over of [
      { overEstimate: true },
      { providerRequestId: "req_x" },
      { costStatus: "METERED" },
    ])
      await expectDbError(refused("B", over), /starts RESERVED/);
    await accepted("B", { createdAt: new Date("1970-01-01T00:00:00Z") }, async (id, tx) => {
      const [row] = await queryRows<{ fresh: boolean }>(
        tx,
        sql`select created_at > now() - interval '1 minute' as fresh
            from model_operations where id = ${id}`,
      );
      expect(row?.fresh).toBe(true);
    });
  });

  it("the owner cannot change, delete or truncate, even with a well-formed apply flag", async () => {
    for (const flag of ["PENDING", "on", ""])
      await expectDbError(
        accepted("B", {}, async (id, tx) => {
          const q =
            flag === "PENDING"
              ? sql`update model_operations set cost_status = 'PENDING' where id = ${id}`
              : flag === "on"
                ? sql`update model_operations set cost_cap_micros = 1 where id = ${id}`
                : sql`delete from model_operations where id = ${id}`;
          const value = flag === "PENDING" ? `${id}:PENDING` : flag;
          await tx.execute(sql`select set_config('levyrail.cost_apply', ${value}, true)`);
          await tx.execute(q);
        }),
        /changes only through cost_events/,
      );
    for (const t of ["model_operations", "model_limits"])
      await expectDbError(pgx.admin.execute(sql.raw(`truncate ${t} cascade`)), /./);
    await expectDbError(
      pgx.admin.execute(sql`update model_limits set context_window_tokens = 1000`),
      /./,
    );
  });
});

// REAL POSTGRES: migration 0016 (LEV-004b-1a, ADR-004a §1, §4) under role levyrail_app.
// Price versions are reference data; budgets are operator data, one per org, currency, period.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, budgets, priceTiers, priceVersions, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const PRICE = "anthropic/claude-haiku-5-5/2026-11-25";

describePg("price versions and budgets (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const org = {} as Record<"A" | "B", string>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      org[k] = await createOrg(pgx.admin, k);
      await pgx.admin
        .insert(budgets)
        .values({ orgId: org[k], currency: "USD", limitMicros: k === "A" ? 10_000_000n : 5n });
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the seed version has the founder's two tiers; bigint round-trips exactly", async () => {
    const [v] = await withOrg(app, org.A, (tx) =>
      tx.select().from(priceVersions).where(eq(priceVersions.id, PRICE)),
    );
    expect([v?.provider, v?.model, v?.currency, v?.sourceUrl]).toEqual([
      "anthropic",
      "claude-haiku-5-5",
      "USD",
      "https://platform.claude.com/docs/en/about-claude/pricing",
    ]);
    const tiers = await withOrg(app, org.B, (tx) =>
      tx.select().from(priceTiers).where(eq(priceTiers.priceVersionId, PRICE)),
    );
    expect(
      tiers
        .map((t) => [t.maxPromptTokens, t.inputMicrosPerMtok, t.outputMicrosPerMtok] as const)
        .sort((a, b) => (a[0] ?? Number.MAX_SAFE_INTEGER) - (b[0] ?? Number.MAX_SAFE_INTEGER)),
    ).toEqual([
      [100_000, 100_000n, 500_000n],
      [null, 500_000n, 2_500_000n],
    ]);
  });

  it("prices never change: the app cannot write them, and even the owner cannot update or delete", async () => {
    for (const stmt of [
      sql`update price_tiers set input_micros_per_mtok = 0`,
      sql`delete from price_tiers`,
      sql`insert into price_versions (id, provider, model, currency, effective_from, source_url, checked_at, checked_by)
          values ('x', 'anthropic', 'm', 'USD', now(), 'https://x', now(), 'app')`,
    ])
      await expectDbError(
        withOrg(app, org.A, (tx) => tx.execute(stmt)),
        /.+/,
      );
    await expectDbError(
      pgx.admin.execute(sql`update price_tiers set input_micros_per_mtok = 0`),
      /append-only/i,
    );
    await expectDbError(
      pgx.admin.execute(sql`delete from price_versions`),
      /append-only|foreign key/i,
    );
  });

  it("tier and version constraints: one unbounded tier, positive bounds, ISO currency, https source", async () => {
    await pgx.admin
      .execute(sql`insert into price_versions (id, provider, model, currency, effective_from, source_url, checked_at, checked_by)
      values ('t/v2', 'anthropic', 'm', 'USD', now(), 'https://example.com/p', now(), 'test')`);
    const tier = (bound: number | null) =>
      pgx.admin.insert(priceTiers).values({
        priceVersionId: "t/v2",
        maxPromptTokens: bound,
        inputMicrosPerMtok: 1n,
        outputMicrosPerMtok: 1n,
      });
    await tier(null);
    await expectDbError(tier(null), /price_tiers_one_unbounded/);
    await expectDbError(tier(0), /price_tiers_bound_positive/);
    await expectDbError(
      pgx.admin.insert(priceTiers).values({
        priceVersionId: "t/v2",
        maxPromptTokens: 10,
        inputMicrosPerMtok: -1n,
        outputMicrosPerMtok: 1n,
      }),
      /price_tiers_prices_nonnegative/,
    );
    await expectDbError(
      pgx.admin
        .execute(sql`insert into price_versions (id, provider, model, currency, effective_from, source_url, checked_at, checked_by)
        values ('t/v3', 'anthropic', 'm', 'usd', now(), 'http://example.com', now(), 'test')`),
      /price_versions_currency_code|price_versions_source_https/,
    );
  });

  it("each tenant reads only its own budget; the app cannot create, change or unblock one", async () => {
    for (const k of ["A", "B"] as const) {
      const rows = await withOrg(app, org[k], (tx) => tx.select().from(budgets));
      expect(rows.map((r) => [r.orgId, r.limitMicros])).toEqual([
        [org[k], k === "A" ? 10_000_000n : 5n],
      ]);
    }
    await expectDbError(
      withOrg(app, org.A, (tx) =>
        tx.insert(budgets).values({ orgId: org.A, currency: "EUR", limitMicros: 1n }),
      ),
      /.+/,
    );
    await expectDbError(
      withOrg(app, org.A, (tx) =>
        tx.update(budgets).set({ limitMicros: 1n }).where(eq(budgets.orgId, org.A)),
      ),
      /.+/,
    );
    await expectDbError(
      withOrg(app, org.A, (tx) =>
        tx
          .update(budgets)
          .set({ blockedAt: null, blockedReason: null })
          .where(eq(budgets.orgId, org.B)),
      ),
      /.+/,
    );
  });

  it("budget constraints: one per org, currency and period; integer, non-negative; block has a reason", async () => {
    const add = (over: Record<string, unknown>) =>
      pgx.admin.insert(budgets).values({ orgId: org.B, currency: "EUR", limitMicros: 1n, ...over });
    await add({});
    await expectDbError(add({}), /budgets_org_currency_period_key/);
    await expectDbError(add({ currency: "PLN", limitMicros: -1n }), /budgets_limit_nonnegative/);
    await expectDbError(add({ currency: "pln" }), /budgets_currency_code/);
    await expectDbError(add({ currency: "CZK", period: "week" }), /budgets_period_known/);
    await expectDbError(add({ currency: "CHF", blockedAt: new Date() }), /budgets_block_reason/);
  });
});

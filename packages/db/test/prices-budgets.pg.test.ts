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
      sql`truncate price_tiers`,
    ])
      await expectDbError(
        withOrg(app, org.A, (tx) => tx.execute(stmt)),
        /permission denied/,
      );
    for (const stmt of [
      sql`update price_tiers set input_micros_per_mtok = 0`,
      sql`delete from price_versions`,
      sql`truncate price_tiers`,
      sql`truncate price_versions cascade`,
    ])
      await expectDbError(pgx.admin.execute(stmt), /append-only/i);
  });

  /** One version with its tiers, in one transaction (as a migration or the operator writes it). */
  const version = (id: string, tiers: [number | null, bigint, bigint][], over = "") =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`insert into price_versions (id, provider, model, currency, effective_from, source_url, checked_at, checked_by)
        values (${id}, 'anthropic', ${`m-${id}`}, 'USD', now(), 'https://example.com/p', now(), ${over === "" ? "test" : over})`);
      for (const [bound, i, o] of tiers)
        await tx.insert(priceTiers).values({
          priceVersionId: id,
          maxPromptTokens: bound,
          inputMicrosPerMtok: i,
          outputMicrosPerMtok: o,
        });
    });

  it("a version is complete at commit: exactly one unbounded tier, prices never fall with the bound", async () => {
    await version("ok", [
      [10, 1n, 1n],
      [null, 2n, 2n],
    ]);
    await expectDbError(version("none", [[50, 1n, 1n]]), /exactly one unbounded tier/);
    await expectDbError(version("empty", []), /exactly one unbounded tier/);
    await expectDbError(
      version("two", [
        [null, 1n, 1n],
        [null, 1n, 1n],
      ]),
      /price_tiers_one_unbounded/,
    );
    await expectDbError(
      version("cheaper-top", [
        [10, 9n, 9n],
        [null, 0n, 9n],
      ]),
      /non-decreasing prices/,
    );
    await expectDbError(
      version("zero-bound", [
        [0, 1n, 1n],
        [null, 1n, 1n],
      ]),
      /price_tiers_bound_positive/,
    );
    await expectDbError(version("neg", [[null, -1n, 1n]]), /price_tiers_prices_nonnegative/);
  });

  it("a committed version is sealed: no tier can be added to it, even by the owner", async () => {
    await expectDbError(
      pgx.admin.insert(priceTiers).values({
        priceVersionId: PRICE,
        maxPromptTokens: 1_000_000_000,
        inputMicrosPerMtok: 0n,
        outputMicrosPerMtok: 0n,
      }),
      /is sealed/,
    );
    const tiers = await pgx.admin
      .select()
      .from(priceTiers)
      .where(eq(priceTiers.priceVersionId, PRICE));
    expect(tiers).toHaveLength(2);
  });

  it("version metadata: one per provider, model and start; ISO currency; https source; names set", async () => {
    await expectDbError(
      pgx.admin
        .execute(sql`insert into price_versions (id, provider, model, currency, effective_from, source_url, checked_at, checked_by)
        values ('dup', 'anthropic', 'claude-haiku-5-5', 'USD', '2026-11-25T00:00:00Z', 'https://x', now(), 'x')`),
      /price_versions_model_from_key/,
    );
    for (const [cur, url, prov, by, re] of [
      ["usd", "https://x", "anthropic", "x", /currency_code/],
      ["USD", "http://x", "anthropic", "x", /source_https/],
      ["USD", "https://x", "openai", "x", /provider_known/],
      ["USD", "https://x", "anthropic", "", /price_versions_named/],
    ] as const)
      await expectDbError(
        pgx.admin
          .execute(sql`insert into price_versions (id, provider, model, currency, effective_from, source_url, checked_at, checked_by)
          values (${`bad-${cur}-${url}-${prov}-${by}`}, ${prov}, 'm', ${cur}, now(), ${url}, now(), ${by})`),
        re,
      );
  });

  it("NaN and Infinity are not money", async () => {
    for (const v of ["NaN", "Infinity"]) {
      await expectDbError(
        pgx.admin.execute(
          sql`insert into budgets (id, org_id, currency, limit_micros) values (gen_random_uuid(), ${org.B}, 'SEK', ${v}::numeric)`,
        ),
        /budgets_limit/,
      );
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`insert into price_versions (id, provider, model, currency, effective_from, source_url, checked_at, checked_by)
            values (${`nan-${v}`}, 'anthropic', ${`m-${v}`}, 'USD', now(), 'https://x', now(), 'x')`);
          await tx.execute(sql`insert into price_tiers (id, price_version_id, max_prompt_tokens, input_micros_per_mtok, output_micros_per_mtok)
            values (gen_random_uuid(), ${`nan-${v}`}, null, ${v}::numeric, 1)`);
        }),
        /price_tiers_prices_nonnegative|integer/,
      );
    }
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
      /permission denied/,
    );
    await expectDbError(
      withOrg(app, org.A, (tx) =>
        tx.update(budgets).set({ limitMicros: 1n }).where(eq(budgets.orgId, org.A)),
      ),
      /permission denied/,
    );
    await expectDbError(
      withOrg(app, org.A, (tx) =>
        tx
          .update(budgets)
          .set({ blockedAt: null, blockedReason: null })
          .where(eq(budgets.orgId, org.B)),
      ),
      /permission denied/,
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

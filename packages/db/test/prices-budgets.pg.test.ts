// REAL POSTGRES: migration 0016 (LEV-004b-1a, ADR-004a §1, §4) under role levyrail_app.
// Price versions are reference data; budgets are operator data, one per org, currency, period.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, budgets, cmsSites, priceTiers, priceVersions, withOrg } from "../src/index.js";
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
      // Two sites per tenant (CLAUDE.md rule 16), though budgets are per org.
      for (const n of [1, 2])
        await pgx.admin.insert(cmsSites).values({
          orgId: org[k],
          kind: "wordpress",
          baseUrl: `https://${k.toLowerCase()}${String(n)}.example`,
          credentialRef: `WP_${k}_${String(n)}`,
        });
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

  it("a version and its tiers may be written under savepoints of one transaction; a later transaction cannot add a tier, even with a forged recorded_at", async () => {
    await pgx.admin.transaction(async (tx) => {
      await tx.transaction(async (sp) => {
        await sp.execute(sql`insert into price_versions (id, provider, model, currency, effective_from, source_url, checked_at, checked_by)
          values ('sp', 'anthropic', 'm-sp', 'USD', now(), 'https://example.com/p', now(), 'test')`);
      });
      await tx.transaction(async (sp) => {
        await sp.insert(priceTiers).values({
          priceVersionId: "sp",
          maxPromptTokens: null,
          inputMicrosPerMtok: 1n,
          outputMicrosPerMtok: 1n,
        });
      });
    });
    await expectDbError(
      pgx.admin.insert(priceTiers).values({
        priceVersionId: "sp",
        maxPromptTokens: 5,
        inputMicrosPerMtok: 0n,
        outputMicrosPerMtok: 0n,
      }),
      /is sealed/,
    );
    // recorded_at is stamped by the database: a forged value cannot keep a version open.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`insert into price_versions (id, provider, model, currency, effective_from, source_url, checked_at, checked_by, recorded_at)
        values ('forged', 'anthropic', 'm-forged', 'USD', now(), 'https://example.com/p', now(), 'test', '2099-01-01T00:00:00Z')`);
      await tx.insert(priceTiers).values({
        priceVersionId: "forged",
        maxPromptTokens: null,
        inputMicrosPerMtok: 1n,
        outputMicrosPerMtok: 1n,
      });
    });
    const [v] = await pgx.admin.select().from(priceVersions).where(eq(priceVersions.id, "forged"));
    expect(v?.recordedAt.getUTCFullYear()).not.toBe(2099);
  });

  it("two transactions sent in one message cannot share a seal: the second cannot add a tier", async () => {
    // A simple-query message with several transactions gives them all the same now(); the seal
    // is the top-level transaction id, which differs (independent review of f7a2e6e).
    await expectDbError(
      pgx.adminPool.query(`
        begin;
        insert into price_versions (id, provider, model, currency, effective_from, source_url, checked_at, checked_by)
          values ('msg', 'anthropic', 'm-msg', 'USD', now(), 'https://example.com/p', now(), 'test');
        insert into price_tiers (id, price_version_id, max_prompt_tokens, input_micros_per_mtok, output_micros_per_mtok)
          values (gen_random_uuid(), 'msg', null, 9, 9);
        commit;
        begin;
        insert into price_tiers (id, price_version_id, max_prompt_tokens, input_micros_per_mtok, output_micros_per_mtok)
          values (gen_random_uuid(), 'msg', 10, 0, 0);
        commit;`),
      /is sealed/,
    );
    const tiers = await pgx.admin
      .select()
      .from(priceTiers)
      .where(eq(priceTiers.priceVersionId, "msg"));
    expect(tiers.map((t) => t.maxPromptTokens)).toEqual([null]);
    // A forged created_xact is replaced by the database.
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`insert into price_versions (id, provider, model, currency, effective_from, source_url, checked_at, checked_by, created_xact)
          values ('fx', 'anthropic', 'm-fx', 'USD', now(), 'https://example.com/p', now(), 'test', '1')`);
        await tx.execute(sql`insert into price_tiers (id, price_version_id, max_prompt_tokens, input_micros_per_mtok, output_micros_per_mtok)
          values (gen_random_uuid(), 'fx', null, 1, 1)`);
        const [v] = await tx.select().from(priceVersions).where(eq(priceVersions.id, "fx"));
        if (v?.createdXact === "1") throw new Error("forged created_xact kept");
        throw new Error("rollback-ok");
      }),
      /rollback-ok/,
    );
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

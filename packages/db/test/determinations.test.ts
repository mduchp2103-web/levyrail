// V2.1 determinations and seller tax settings (brief 11, PR D2).
import type { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_FALLBACK_POLICY,
  type Db,
  getTaxSettingAt,
  recordTaxSetting,
  taxDeterminations,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { first, freshPglite } from "./pglite.js";
import { payment, supply } from "./supply-fixtures.js";

let client: PGlite;
let db: Db;
let org: string;
beforeEach(async () => {
  ({ client, db } = await freshPglite());
  org = await createOrg(db, "A");
});

async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    const out: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) out.push(e.message);
    return out.join(" <- ");
  }
  return "succeeded";
}

const amounts = {
  rateNum: 23n,
  rateDen: 100n,
  taxableNum: 1n,
  taxableDen: 50n,
  taxableCurrency: "PLN",
  taxNum: 23n,
  taxDen: 5000n,
  taxCurrency: "PLN",
  taxInTaxCurrencyNum: 23n,
  taxInTaxCurrencyDen: 5000n,
};
const base = (over: Partial<typeof taxDeterminations.$inferInsert> = {}) => ({
  orgId: org,
  basis: "final",
  status: "calculated",
  jurisdiction: "PL",
  taxType: "vat",
  mechanism: "standard",
  en16931Category: "S",
  engineVersion: "test",
  computedAt: new Date("2027-03-04T10:30:00Z"),
  ...amounts,
  ...over,
});
const noAmounts = Object.fromEntries(Object.keys(amounts).map((k) => [k, null]));

describe("tax_determinations (V2.1)", () => {
  it("calculated needs every amount; any other status carries none", async () => {
    const p = await payment(db, org, "p", 100n);
    await db.insert(taxDeterminations).values(base({ transactionId: p }));
    expect(
      await failure(db.insert(taxDeterminations).values(base({ transactionId: p, taxNum: null }))),
    ).toMatch(/tax_determinations_amounts_iff_calculated/);
    expect(
      await failure(
        db.insert(taxDeterminations).values(base({ transactionId: p, status: "needs_review" })),
      ),
    ).toMatch(/amounts_iff_calculated|no_amounts_unless_calculated/);
    await db.insert(taxDeterminations).values(
      base({
        transactionId: p,
        status: "needs_review",
        mechanism: null,
        reviewReasons: ["NO_RULEPACK"],
        ...noAmounts,
      }),
    );
  });

  it("a final determination must link a supply or a payment", async () => {
    expect(await failure(db.insert(taxDeterminations).values(base()))).toMatch(
      /tax_determinations_final_links/,
    );
    const s = await supply(db, org, "s", 100n);
    await db.insert(taxDeterminations).values(base({ supplyId: s }));
  });

  it("a correction is a new row with supersedes_id; the old row stays as it was", async () => {
    const p = await payment(db, org, "p", 100n);
    const old = first(
      await db
        .insert(taxDeterminations)
        .values(base({ transactionId: p }))
        .returning(),
    );
    const fixed = first(
      await db
        .insert(taxDeterminations)
        .values(
          base({
            transactionId: p,
            supersedesId: old.id,
            rateNum: 8n,
            taxNum: 8n,
            taxInTaxCurrencyNum: 8n,
          }),
        )
        .returning(),
    );
    expect(fixed.supersedesId).toBe(old.id);
    const rows = await db.select().from(taxDeterminations);
    expect(rows.find((r) => r.id === old.id)).toEqual(old);
    expect(await failure(client.query("update tax_determinations set rate_num = 1"))).toMatch(
      /append-only/,
    );
    // Only one correction may supersede a row.
    expect(
      await failure(
        db.insert(taxDeterminations).values(base({ transactionId: p, supersedesId: old.id })),
      ),
    ).toMatch(/tax_determinations_supersedes_id_key/);
  });

  it("refuses links to another org", async () => {
    const orgB = await createOrg(db, "B");
    const pB = await payment(db, orgB, "pB", 100n);
    expect(await failure(db.insert(taxDeterminations).values(base({ transactionId: pB })))).toMatch(
      /cross-tenant reference: transaction_id/,
    );
  });
});

describe("seller tax settings (two time axes)", () => {
  const d = (s: string) => new Date(s);

  it("returns the value in force at `at`, as known at `knownAt`", async () => {
    await recordTaxSetting(db, {
      orgId: org,
      kind: "fx_method",
      jurisdiction: "PL",
      value: { method: "default", elected_from: null },
      validFrom: d("2027-01-01T00:00:00Z"),
      approvedBy: "founder",
      recordedAt: d("2027-01-01T00:00:00Z"),
    });
    // On 2027-05-10 the seller elects the ECB rate from 2027-06-01.
    await recordTaxSetting(db, {
      orgId: org,
      kind: "fx_method",
      jurisdiction: "PL",
      value: { method: "ecb_elected", elected_from: "2027-06-01" },
      validFrom: d("2027-06-01T00:00:00Z"),
      approvedBy: "founder",
      reference: "election letter 2027/05",
      recordedAt: d("2027-05-10T00:00:00Z"),
    });
    // The dates are in 2027, after the real clock: always say what Levyrail knew and when.
    const at = (a: string, k = "2027-12-31T00:00:00Z") =>
      getTaxSettingAt(db, org, "fx_method", "PL", d(a), d(k));
    expect(await at("2027-03-01T00:00:00Z")).toEqual({ method: "default", elected_from: null });
    expect(await at("2027-07-01T00:00:00Z")).toEqual({
      method: "ecb_elected",
      elected_from: "2027-06-01",
    });
    // What was known on 2027-05-01 about July: still the default (the election came later).
    expect(await at("2027-07-01T00:00:00Z", "2027-05-01T00:00:00Z")).toEqual({
      method: "default",
      elected_from: null,
    });
    expect(await at("2026-12-31T00:00:00Z")).toBeUndefined();
  });

  it("a jurisdiction's setting wins over the everywhere one", async () => {
    const common = {
      orgId: org,
      kind: "fx_method" as const,
      validFrom: d("2027-01-01T00:00:00Z"),
      approvedBy: "x",
    };
    await recordTaxSetting(db, {
      ...common,
      jurisdiction: null,
      value: { method: "default", elected_from: null },
    });
    await recordTaxSetting(db, {
      ...common,
      jurisdiction: "PL",
      value: { method: "income_tax_method", elected_from: null },
    });
    expect(
      await getTaxSettingAt(db, org, "fx_method", "PL", d("2027-02-01T00:00:00Z")),
    ).toMatchObject({ method: "income_tax_method" });
    expect(
      await getTaxSettingAt(db, org, "fx_method", "DE", d("2027-02-01T00:00:00Z")),
    ).toMatchObject({ method: "default" });
  });

  it("fallback_policy defaults to block and is checked against the contracts schema", async () => {
    expect(
      await getTaxSettingAt(db, org, "fallback_policy", "PL", d("2027-02-01T00:00:00Z")),
    ).toEqual(DEFAULT_FALLBACK_POLICY);
    await expect(
      recordTaxSetting(db, {
        orgId: org,
        kind: "fallback_policy",
        jurisdiction: null,
        value: { policy_ref: "x", rules: [{ action: "sell_net" }] },
        validFrom: d("2027-01-01T00:00:00Z"),
        approvedBy: "x",
      }),
    ).rejects.toThrow();
    await expect(
      recordTaxSetting(db, {
        orgId: org,
        kind: "fx_method",
        jurisdiction: "PL",
        value: { method: "spot" },
        validFrom: d("2027-01-01T00:00:00Z"),
        approvedBy: "x",
      }),
    ).rejects.toThrow();
  });

  it("is append-only", async () => {
    await recordTaxSetting(db, {
      orgId: org,
      kind: "fx_method",
      jurisdiction: "PL",
      value: { method: "default", elected_from: null },
      validFrom: d("2027-01-01T00:00:00Z"),
      approvedBy: "x",
    });
    for (const stmt of [
      "update tax_settings set kind = kind",
      "delete from tax_settings",
      "truncate tax_settings",
    ])
      expect(await failure(client.query(stmt))).toMatch(/append-only/);
  });
});

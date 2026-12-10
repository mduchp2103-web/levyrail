import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { VatInfo } from "@levyrail/contracts/api";
import { equals, parseDecimal } from "@levyrail/money";
import { describe, expect, it } from "vitest";
import {
  MEMBER_STATES,
  RATES,
  REASON_CODES,
  type ViesInput,
  type VatBlock,
  vatInfo,
  viesNeeded,
} from "../src/index.js";

const AS_OF = new Date("2026-12-10T12:00:00.000Z");
const NOT_ASKED: ViesInput = { state: "not_asked" };
const answered = (
  result: "valid" | "invalid" | "unavailable" | "invalid_format" | "not_supported",
  consultationNumber: string | null = null,
): ViesInput => ({
  state: "answered",
  result,
  checkedAt: new Date("2026-12-10T12:00:05.000Z"),
  consultationNumber,
});

const docs = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL("../../../docs/debut/f7-vat-rates-tedb-2026-12-05.json", import.meta.url),
    ),
    "utf8",
  ),
) as { countries: Record<string, { iso: string; standard: { rate: string } }> };
/** The expected rate comes from the docs file, never copied into a test. */
const docRate = (iso: string): string => {
  const entry = Object.values(docs.countries).find((c) => c.iso === iso);
  if (entry === undefined) throw new Error(`no ${iso} in the docs file`);
  return entry.standard.rate;
};
const sameRate = (a: string | null, b: string): boolean =>
  a !== null && equals(parseDecimal(a), parseDecimal(b));

const base = {
  supply_kind: "electronic_service",
  supplier_country: "PL",
  customer_country: "DE",
  customer_territory: "mainland",
  single_establishment: true,
  customer_kind: "consumer",
};
const facts = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...base,
  ...over,
});
const run = (f: unknown, vies: ViesInput = NOT_ASKED, asOf: Date = AS_OF): VatBlock =>
  vatInfo(f, RATES, vies, asOf);

/** Every block, whatever the case, must be a valid `VatInfo` of the contract once stored. */
const asContract = (b: VatBlock): unknown =>
  VatInfo.parse({ ...b, version: 1, as_of: AS_OF.toISOString() });

describe("one case per country (spec §7, 1)", () => {
  it.each(MEMBER_STATES.map((m) => m.iso))(
    "a consumer in %s, supplier in another State above the threshold: its own standard rate",
    (iso) => {
      const supplier = iso === "PL" ? "DE" : "PL";
      const b = run(
        facts({
          customer_country: iso,
          supplier_country: supplier,
          small_supplier_threshold: "does_not_apply",
        }),
      );
      expect(b.outcome).toBe("taxed_in_customer_country");
      expect(b.rule_row).toBe(10);
      expect(b.taxed_in).toBe(iso);
      expect(sameRate(b.rate, docRate(iso))).toBe(true);
      expect(b.rates_table).toEqual({ snapshot_id: RATES.id, date: "2026-12-05" });
      asContract(b);
    },
  );
});

describe("the rows of the table (spec §3, §7, 2)", () => {
  it("row 1: a missing or malformed fact, never a default rate", () => {
    for (const bad of [
      null,
      "vat",
      {},
      facts({ customer_kind: undefined }),
      facts({ extra: 1 }),
      facts({ customer_country: "EL" }),
    ]) {
      const b = run(bad);
      expect([b.outcome, b.rule_row, b.reason, b.rate, b.taxed_in]).toEqual([
        "needs_review",
        1,
        "facts_malformed",
        null,
        null,
      ]);
      asContract(b);
    }
  });

  it("row 1: goods, a customer outside the 27, a special territory or unknown, several establishments", () => {
    const cases: [Record<string, unknown>, string][] = [
      [facts({ supply_kind: "goods" }), "supply_goods"],
      [facts({ customer_country: "VN" }), "customer_outside_eu"],
      [facts({ customer_country: "GB" }), "customer_outside_eu"],
      [facts({ customer_territory: "special_territory" }), "territory_not_mainland"],
      [facts({ customer_territory: "unknown" }), "territory_not_mainland"],
      [facts({ single_establishment: false }), "multiple_establishments"],
    ];
    for (const [f, reason] of cases) {
      const b = run(f);
      expect([b.outcome, b.rule_row, b.reason, b.rate]).toEqual(["needs_review", 1, reason, null]);
      asContract(b);
    }
  });

  it("row 1 comes before row 2: goods to a business is row 1, not 2", () => {
    expect(run(facts({ supply_kind: "goods", customer_kind: "business" })).rule_row).toBe(1);
  });

  it("row 2: another service is outside level 1, for a consumer and for a business", () => {
    for (const kind of ["consumer", "business"]) {
      const b = run(facts({ supply_kind: "other_service", customer_kind: kind }));
      expect([b.outcome, b.rule_row, b.reason, b.rate]).toEqual([
        "needs_review",
        2,
        "outside_level_1",
        null,
      ]);
    }
  });

  it("row 3: a business in the supplier's own State is domestic and VIES is not asked, whatever it said", () => {
    const f = facts({
      customer_kind: "business",
      supplier_country: "DE",
      customer_vat_id: "DE123456789",
    });
    for (const vies of [NOT_ASKED, answered("invalid"), answered("unavailable")]) {
      const b = run(f, vies);
      expect([b.outcome, b.rule_row, b.taxed_in, b.vies]).toEqual(["domestic", 3, "DE", null]);
      expect(sameRate(b.rate, docRate("DE"))).toBe(true);
    }
    // Without any VAT number too: the same State needs none.
    expect(run(facts({ customer_kind: "business", supplier_country: "DE" })).rule_row).toBe(3);
  });

  it("row 4: no VAT number, or one whose prefix is not the customer's State: needs_review, not a consumer", () => {
    for (const id of [undefined, "FR12345678901", "PL1234567890"]) {
      const b = run(facts({ customer_kind: "business", customer_vat_id: id }), answered("valid"));
      expect([b.outcome, b.rule_row, b.reason, b.rate, b.vies]).toEqual([
        "needs_review",
        4,
        "no_usable_vat_number",
        null,
        null,
      ]);
      asContract(b);
    }
  });

  it("row 4: a Greek number with the ISO prefix GR is refused with its own code; EL is the VIES prefix", () => {
    const f = { customer_kind: "business", customer_country: "GR", supplier_country: "PL" };
    const gr = run(facts({ ...f, customer_vat_id: "GR123456789" }), answered("valid"));
    expect([gr.rule_row, gr.reason]).toEqual([4, "vat_prefix_gr_use_el"]);
    const el = run(facts({ ...f, customer_vat_id: "EL123456789" }), answered("valid"));
    expect([el.outcome, el.rule_row, el.taxed_in]).toEqual(["reverse_charge", 7, "GR"]);
  });

  const business = facts({ customer_kind: "business", customer_vat_id: "DE123456789" });

  it("row 5: invalid, invalid_format and not_supported need review and keep what VIES said", () => {
    for (const result of ["invalid", "invalid_format", "not_supported"] as const) {
      const b = run(business, answered(result));
      expect([b.outcome, b.rule_row, b.reason, b.rate, b.tax_exact]).toEqual([
        "needs_review",
        5,
        "vat_number_not_valid_or_checkable",
        null,
        null,
      ]);
      expect(b.vies).toEqual({
        result,
        checked_at: "2026-12-10T12:00:05.000Z",
        consultation_number: null,
      });
      asContract(b);
    }
  });

  it("row 6: not asked yet, or unavailable, is not_checked: no conclusion, no rate; unavailable keeps its time", () => {
    const none = run(business, NOT_ASKED);
    expect([none.outcome, none.rule_row, none.reason, none.rate, none.vies]).toEqual([
      "not_checked",
      6,
      "vies_not_asked",
      null,
      null,
    ]);
    const down = run(business, answered("unavailable"));
    expect([down.outcome, down.rule_row, down.reason, down.rate]).toEqual([
      "not_checked",
      6,
      "vies_unavailable",
      null,
    ]);
    expect(down.vies?.result).toBe("unavailable");
    asContract(none);
    asContract(down);
  });

  it("row 7: valid, another State, inside or outside the EU supplier: reverse charge, no rate, the answer kept", () => {
    for (const supplier of ["PL", "FR", "VN", "GB"]) {
      const b = run(
        { ...business, supplier_country: supplier },
        answered("valid", "WAPIA2350123456"),
      );
      expect([b.outcome, b.rule_row, b.reason, b.taxed_in, b.rate, b.tax_exact]).toEqual([
        "reverse_charge",
        7,
        null,
        "DE",
        null,
        null,
      ]);
      expect(b.vies).toEqual({
        result: "valid",
        checked_at: "2026-12-10T12:00:05.000Z",
        consultation_number: "WAPIA2350123456",
      });
      asContract(b);
    }
  });

  it("row 8: a consumer in the supplier's own State pays that State's rate, whatever the threshold says", () => {
    for (const threshold of ["applies", "does_not_apply", "unknown"]) {
      const b = run(facts({ supplier_country: "DE", small_supplier_threshold: threshold }));
      expect([b.outcome, b.rule_row, b.taxed_in]).toEqual(["domestic", 8, "DE"]);
      expect(sameRate(b.rate, docRate("DE"))).toBe(true);
    }
  });

  it("row 9: a supplier outside the 27 owes the customer's State, unless it claims the threshold (row 12)", () => {
    for (const threshold of [undefined, "unknown", "does_not_apply"]) {
      const b = run(facts({ supplier_country: "VN", small_supplier_threshold: threshold }));
      expect([b.outcome, b.rule_row, b.taxed_in]).toEqual(["taxed_in_customer_country", 9, "DE"]);
      expect(sameRate(b.rate, docRate("DE"))).toBe(true);
    }
  });

  it("row 10: above the threshold the customer's State is taxed", () => {
    const b = run(facts({ small_supplier_threshold: "does_not_apply" }));
    expect([b.outcome, b.rule_row, b.taxed_in]).toEqual(["taxed_in_customer_country", 10, "DE"]);
  });

  it("row 11: an EU supplier at or below the threshold is taxed in its own State", () => {
    const b = run(facts({ small_supplier_threshold: "applies" }));
    expect([b.outcome, b.rule_row, b.taxed_in]).toEqual(["taxed_in_supplier_country", 11, "PL"]);
    expect(sameRate(b.rate, docRate("PL"))).toBe(true);
    asContract(b);
  });

  it("row 12: the threshold needs an EU supplier", () => {
    const b = run(facts({ supplier_country: "VN", small_supplier_threshold: "applies" }));
    expect([b.outcome, b.rule_row, b.reason, b.rate]).toEqual([
      "needs_review",
      12,
      "threshold_needs_eu_supplier",
      null,
    ]);
  });

  it("row 13: an EU supplier with the threshold unknown needs review and lists both rates as information", () => {
    for (const threshold of [undefined, "unknown"]) {
      const b = run(facts({ small_supplier_threshold: threshold }));
      expect([b.outcome, b.rule_row, b.reason, b.rate, b.taxed_in]).toEqual([
        "needs_review",
        13,
        "threshold_not_known",
        null,
        null,
      ]);
      expect(b.candidate_rates).toEqual([
        { country: "DE", rate: RATES.rate("DE")?.standard },
        { country: "PL", rate: RATES.rate("PL")?.standard },
      ]);
      asContract(b);
    }
  });

  it("no case matches two rows: the same facts give one row for every VIES answer of a consumer", () => {
    const f = facts({ small_supplier_threshold: "applies" });
    const rows = [NOT_ASKED, answered("valid"), answered("invalid")].map((v) => run(f, v).rule_row);
    expect(new Set(rows)).toEqual(new Set([11]));
  });
});

describe("money (spec §3, §7, 7; hard rule 1)", () => {
  const priced = (amount: string, over: Record<string, unknown> = {}): VatBlock =>
    run(
      facts({
        supplier_country: "DE",
        customer_country: "PL",
        small_supplier_threshold: "does_not_apply",
        net_amount: amount,
        currency: "EUR",
        ...over,
      }),
    );

  it("1 000 001 micro-units at 23 % is exactly 230000.23 micro-units, never rounded in storage", () => {
    const b = priced("1000001");
    expect([b.rule_row, b.rate, b.net_amount, b.currency, b.tax_exact]).toEqual([
      10,
      "23",
      "1000001",
      "EUR",
      "230000.23",
    ]);
    asContract(b);
  });

  it("the display string rounds once, half up, in currency units, and says which currency", () => {
    // 100 EUR (100 000 000 micro) at 23 % = 23 EUR.
    expect(priced("100000000").tax_display).toBe("23.00 EUR");
    // At 20 % (Austria): 25 000 micro-units of net is 5 000 of tax = 0.005 EUR, which half up makes
    // 0.01; 24 995 is 4 999 of tax and stays 0.00. The exact value is kept either way.
    const at = (net: string) => priced(net, { customer_country: "AT" });
    expect([at("25000").tax_exact, at("25000").tax_display]).toEqual(["5000", "0.01 EUR"]);
    expect([at("24995").tax_exact, at("24995").tax_display]).toEqual(["4999", "0.00 EUR"]);
  });

  it("a rate that is not terminating keeps an exact fraction, a rate of 25.5 stays exact", () => {
    const fi = run(
      facts({
        customer_country: "FI",
        supplier_country: "DE",
        small_supplier_threshold: "does_not_apply",
        net_amount: "1000000",
        currency: "EUR",
      }),
    );
    expect([fi.rate, fi.tax_exact, fi.tax_display]).toEqual(["25.5", "255000", "0.26 EUR"]);
    expect(fi.tax_display).not.toBeNull();
  });

  it("no rate, no tax: reverse charge, needs_review and not_checked give the amount back and no tax", () => {
    const f = {
      net_amount: "5000000",
      currency: "EUR",
      customer_kind: "business",
      customer_vat_id: "DE123456789",
    };
    for (const b of [
      run(facts(f), answered("valid")),
      run(facts(f), NOT_ASKED),
      run(facts({ ...f, supply_kind: "goods" })),
    ]) {
      expect([b.net_amount, b.currency, b.tax_exact, b.tax_display]).toEqual([
        "5000000",
        "EUR",
        null,
        null,
      ]);
    }
  });

  it("without an amount there is none in the block; malformed facts echo nothing", () => {
    expect(run(facts()).net_amount).toBeNull();
    const bad = run(facts({ net_amount: "1.5", currency: "EUR" }));
    expect([bad.reason, bad.net_amount, bad.currency]).toEqual(["facts_malformed", null, null]);
  });

  it("a very large amount stays exact", () => {
    const b = priced("9".repeat(30), { customer_country: "HU" });
    expect(b.tax_exact).toBe(
      `${(BigInt("9".repeat(30)) * 27n) / 100n}.${(BigInt("9".repeat(30)) * 27n) % 100n}`.replace(
        /\.0+$/,
        "",
      ),
    );
  });
});

describe("the table age (spec §5, 2) and determinism", () => {
  it("a snapshot older than 120 days at asOf gives needs_review, not a rate; 120 days is still fine", () => {
    const ok = run(
      facts({ small_supplier_threshold: "does_not_apply" }),
      NOT_ASKED,
      new Date("2027-04-04T23:00:00Z"),
    );
    expect(ok.rule_row).toBe(10);
    const old = run(
      facts({ small_supplier_threshold: "does_not_apply" }),
      NOT_ASKED,
      new Date("2027-04-05T00:00:00Z"),
    );
    expect([old.outcome, old.rule_row, old.reason, old.rate]).toEqual([
      "needs_review",
      1,
      "rates_table_stale",
      null,
    ]);
    asContract(old);
    // Reverse charge needs no rate, yet the table is not used when it is stale: no half answers.
    const rc = run(
      facts({ customer_kind: "business", customer_vat_id: "DE123456789" }),
      answered("valid"),
      new Date("2027-06-01T00:00:00Z"),
    );
    expect(rc.reason).toBe("rates_table_stale");
  });

  it("the same arguments give the same block, and the facts are not touched", () => {
    const f = facts({ small_supplier_threshold: "applies", net_amount: "7", currency: "EUR" });
    const copy = structuredClone(f);
    expect(run(f)).toEqual(run(f));
    expect(f).toEqual(copy);
  });
});

describe("what a block may say (spec §7, 10)", () => {
  const everything: VatBlock[] = [];
  it("collects a block of every row", () => {
    const b = facts({ customer_kind: "business", customer_vat_id: "DE123456789" });
    everything.push(
      run(null),
      run(facts({ supply_kind: "other_service" })),
      run(facts({ supplier_country: "DE", customer_kind: "business" })),
      run(b, answered("valid")),
      run(b, answered("invalid")),
      run(b, answered("unavailable")),
      run(facts({ small_supplier_threshold: "does_not_apply" })),
      run(facts({ small_supplier_threshold: "applies" })),
      run(facts({ supplier_country: "VN", small_supplier_threshold: "applies" })),
      run(facts()),
    );
    expect(new Set(everything.map((x) => x.rule_row)).size).toBeGreaterThanOrEqual(9);
  });

  it("always says it is not an invoice, and never calls anything compliant, correct or valid for tax", () => {
    for (const b of everything) {
      expect(b.note).toBe("not_an_invoice");
      expect(JSON.stringify(b)).not.toMatch(/compliant|correct|valid for tax/i);
      if (b.reason !== null) expect(REASON_CODES).toContain(b.reason);
    }
  });

  it("uses only reason codes of the closed list, each of them shaped as the contract wants", () => {
    for (const code of REASON_CODES) expect(code).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
    expect(new Set(REASON_CODES).size).toBe(REASON_CODES.length);
  });
});

describe("viesNeeded: the worker asks VIES only when rows 4 to 7 need an answer", () => {
  const b = (over: Record<string, unknown> = {}) =>
    facts({ customer_kind: "business", customer_vat_id: "DE123456789", ...over });
  const need = (f: unknown, asOf: Date = AS_OF) => viesNeeded(f, RATES, asOf);

  it("a business in another State with a usable number: its VIES prefix and number", () => {
    expect(need(b())).toEqual({ prefix: "DE", number: "123456789" });
    expect(need(b({ customer_country: "GR", customer_vat_id: "EL123456789" }))).toEqual({
      prefix: "EL",
      number: "123456789",
    });
  });

  it("nothing to ask: a consumer, the same State, no or a mismatching number, GR prefix, level 1 not met, a stale table, malformed facts", () => {
    const nothing = [
      facts(),
      b({ supplier_country: "DE" }),
      b({ customer_vat_id: undefined }),
      b({ customer_vat_id: "FR123456789" }),
      b({ customer_country: "GR", customer_vat_id: "GR123456789" }),
      b({ supply_kind: "other_service" }),
      b({ supply_kind: "goods" }),
      b({ customer_territory: "unknown" }),
      b({ single_establishment: false }),
      b({ customer_country: "VN", customer_vat_id: "VN123456789" }),
      null,
    ];
    for (const f of nothing) expect(need(f)).toBeNull();
    expect(need(b(), new Date("2027-06-01T00:00:00Z"))).toBeNull();
  });

  it("agrees with vatInfo: whatever viesNeeded asks, the block without an answer is not_checked (row 6)", () => {
    expect(need(b())).not.toBeNull();
    expect(run(b()).rule_row).toBe(6);
  });
});

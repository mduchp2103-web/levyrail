import { describe, expect, it } from "vitest";
import { checkFacts } from "../src/index.js";

const base: Record<string, unknown> = {
  supply_kind: "electronic_service",
  supplier_country: "PL",
  customer_country: "DE",
  customer_territory: "mainland",
  single_establishment: true,
  customer_kind: "consumer",
};

describe("checkFacts: the closed object of spec §2", () => {
  it("accepts the required facts and gives the defaults", () => {
    expect(checkFacts(base)).toEqual({
      ok: true,
      facts: {
        supplyKind: "electronic_service",
        supplierCountry: "PL",
        customerCountry: "DE",
        customerTerritory: "mainland",
        singleEstablishment: true,
        customerKind: "consumer",
        customerVatId: null,
        smallSupplierThreshold: "unknown",
        netAmount: null,
        currency: null,
      },
    });
  });

  it("keeps the optional facts, and the amount is a bigint (hard rule 1)", () => {
    const r = checkFacts({
      ...base,
      customer_kind: "business",
      customer_vat_id: "DE123456789",
      small_supplier_threshold: "applies",
      net_amount: "1000001",
      currency: "EUR",
    });
    expect(r.ok && r.facts.netAmount).toBe(1000001n);
    expect(r.ok && r.facts.customerVatId).toBe("DE123456789");
    expect(r.ok && r.facts.smallSupplierThreshold).toBe("applies");
    const big = checkFacts({ ...base, net_amount: "9".repeat(30), currency: "EUR" });
    expect(big.ok && big.facts.netAmount).toBe(BigInt("9".repeat(30)));
  });

  it.each(Object.keys(base))("a missing required fact (%s) names that field", (key) => {
    const rest = Object.fromEntries(Object.entries(base).filter(([k]) => k !== key));
    expect(checkFacts(rest)).toEqual({ ok: false, field: key });
  });

  it("refuses wrong types and values, naming the field", () => {
    const cases: [string, unknown][] = [
      ["supply_kind", "software"],
      ["supply_kind", 1],
      ["supplier_country", "pl"],
      ["supplier_country", "POL"],
      ["supplier_country", "EL"],
      ["customer_country", "EL"],
      ["customer_country", null],
      ["customer_territory", "island"],
      ["single_establishment", "true"],
      ["single_establishment", 1],
      ["customer_kind", "company"],
      ["customer_vat_id", "de123"],
      ["customer_vat_id", "D"],
      ["customer_vat_id", 12345678],
      ["small_supplier_threshold", "maybe"],
    ];
    for (const [field, value] of cases) {
      expect(checkFacts({ ...base, [field]: value }), `${field}=${String(value)}`).toEqual({
        ok: false,
        field,
      });
    }
  });

  it("refuses an unknown field", () => {
    expect(checkFacts({ ...base, customer_name: "Acme" })).toEqual({
      ok: false,
      field: "customer_name",
    });
  });

  it("refuses an amount without a currency, a currency without an amount, and non-micro strings", () => {
    expect(checkFacts({ ...base, net_amount: "100" })).toEqual({ ok: false, field: "currency" });
    expect(checkFacts({ ...base, currency: "EUR" })).toEqual({ ok: false, field: "net_amount" });
    for (const bad of ["01", "-1", "1.5", "1e3", "", " 1", 100, 1n, "1".repeat(31)]) {
      expect(checkFacts({ ...base, net_amount: bad, currency: "EUR" }), String(bad)).toEqual({
        ok: false,
        field: "net_amount",
      });
    }
    expect(checkFacts({ ...base, net_amount: "100", currency: "eur" })).toEqual({
      ok: false,
      field: "currency",
    });
  });

  it("refuses what is not an object", () => {
    for (const bad of [null, undefined, "vat", 1, [], [base]]) {
      expect(checkFacts(bad)).toEqual({ ok: false, field: "vat" });
    }
  });

  it("does not decide about countries: a customer outside the 27 is well-formed (row 1 decides)", () => {
    expect(checkFacts({ ...base, customer_country: "VN" }).ok).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { checkFacts } from "../../packages/vat-info/src/facts.js";

const facts = {
  supply_kind: "electronic_service",
  supplier_country: "PL",
  customer_country: "DE",
  customer_territory: "mainland",
  single_establishment: true,
  customer_kind: "business",
  customer_vat_id: "DE123456789",
};

describe("VAT facts validation (ADR-012)", () => {
  it("accepts a well-formed VAT identifier", () => {
    expect(checkFacts(facts)).toMatchObject({
      ok: true,
      facts: { customerVatId: facts.customer_vat_id },
    });
  });

  it.each([
    { kind: "overlong", id: "DE" + "1".repeat(15) },
    { kind: "too short", id: "DE1" },
    { kind: "punctuation", id: "DE123/456789" },
    { kind: "null byte", id: "DE123\u0000456789" },
    { kind: "Unicode lookalike", id: "DＥ123456789" },
  ])("rejects a $kind VAT identifier", ({ id }) => {
    expect(checkFacts({ ...facts, customer_vat_id: id })).toEqual({
      ok: false,
      field: "customer_vat_id",
    });
  });

  it("accepts 14 characters after the country code", () => {
    const id = "DE" + "1".repeat(14);
    expect(checkFacts({ ...facts, customer_vat_id: id })).toMatchObject({
      ok: true,
      facts: { customerVatId: id },
    });
  });

  it.each(["-1", "1.5", "1e6", " 1", "01", "0x10", "", "1".repeat(31), 1])(
    "rejects a non-canonical micro-unit amount %j",
    (amount) => {
      expect(checkFacts({ ...facts, net_amount: amount, currency: "EUR" })).toEqual({
        ok: false,
        field: "net_amount",
      });
    },
  );

  it.each(["0", "9".repeat(30)])("parses a boundary amount %s as bigint", (amount) => {
    expect(checkFacts({ ...facts, net_amount: amount, currency: "EUR" })).toMatchObject({
      ok: true,
      facts: { netAmount: BigInt(amount) },
    });
  });

  it.todo("#1270 proposal VAT input returns the documented 4xx once the HTTP schema accepts VAT");
});

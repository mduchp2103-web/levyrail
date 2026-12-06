// VAT information (ADR-012; docs/api-spec-v1.md §4.13): the facts of a propose body, the block of a
// receipt, and that nothing here can be a JSON number for money. Every negative case changes one part
// of a valid example.
import { describe, expect, it } from "vitest";
import {
  ProposeGenericActionRequest,
  ReceiptVat,
  VatFacts,
  VatInfo,
} from "../../packages/contracts/src/api/index.js";

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown): boolean =>
  schema.safeParse(v).success;
const without = (o: object, field: string): object =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));

const facts = {
  supply_kind: "electronic_service",
  supplier_country: "PL",
  customer_country: "DE",
  customer_territory: "mainland",
  single_establishment: true,
  customer_kind: "business",
  customer_vat_id: "DE123456789",
  small_supplier_threshold: "unknown",
  net_amount: "100000000",
  currency: "EUR",
};
const block = {
  version: 1,
  outcome: "reverse_charge",
  reason: null,
  rule_row: 7,
  taxed_in: null,
  rate: null,
  candidate_rates: null,
  net_amount: "100000000",
  currency: "EUR",
  tax_exact: null,
  tax_display: null,
  vies: { result: "valid", checked_at: "2026-12-10T10:00:00.000Z", consultation_number: null },
  rates_table: { snapshot_id: "tedb-2026-12-05", date: "2026-12-05" },
  as_of: "2026-12-10T09:59:00.000Z",
  note: "not_an_invoice",
};

describe("VatFacts (the top-level vat of a propose body)", () => {
  it("accepts the facts, with and without the optional ones", () => {
    expect(ok(VatFacts, facts)).toBe(true);
    const minimal = [
      "customer_vat_id",
      "small_supplier_threshold",
      "net_amount",
      "currency",
    ].reduce(without, facts);
    expect(ok(VatFacts, minimal)).toBe(true);
  });
  it("is closed: an org, an action or any other field is refused", () => {
    for (const extra of [{ org_id: "x" }, { action_id: "x" }, { rate: "0.23" }, { tax: "1" }])
      expect(ok(VatFacts, { ...facts, ...extra })).toBe(false);
  });
  it("needs every required fact, each of a closed value", () => {
    for (const f of [
      "supply_kind",
      "supplier_country",
      "customer_country",
      "customer_territory",
      "single_establishment",
      "customer_kind",
    ])
      expect(ok(VatFacts, without(facts, f)), f).toBe(false);
    for (const [k, v] of [
      ["supply_kind", "service"],
      ["customer_kind", "company"],
      ["customer_territory", "island"],
      ["small_supplier_threshold", "maybe"],
      ["single_establishment", "true"],
      ["supplier_country", "pl"],
      ["customer_country", "DEU"],
      ["customer_vat_id", "123456789"],
      ["customer_vat_id", "DE 123456789"],
    ] as const)
      expect(ok(VatFacts, { ...facts, [k]: v }), `${k}=${v}`).toBe(false);
  });
  it("holds the amount as an integer string, with its currency, both or neither", () => {
    for (const net_amount of [100, "1.5", "-1", "01", "", "1e6"])
      expect(ok(VatFacts, { ...facts, net_amount }), String(net_amount)).toBe(false);
    expect(ok(VatFacts, without(facts, "currency"))).toBe(false);
    expect(ok(VatFacts, without(facts, "net_amount"))).toBe(false);
    expect(ok(VatFacts, { ...facts, currency: "eur" })).toBe(false);
  });
  it("is a top-level key of the propose body, optional, and the body stays closed", () => {
    const body = {
      type: "custom.hello",
      payload: {},
      estimate: { amount_micros: "0", currency: "EUR" },
      expires_at: "2026-12-10T10:00:00Z",
    };
    expect(ok(ProposeGenericActionRequest, body)).toBe(true);
    expect(ok(ProposeGenericActionRequest, { ...body, vat: facts })).toBe(true);
    expect(ok(ProposeGenericActionRequest, { ...body, vat: { ...facts, org_id: "x" } })).toBe(
      false,
    );
    // inside the payload it is just payload content: the facts have one place only
    expect(ok(ProposeGenericActionRequest, { ...body, vta: facts })).toBe(false);
  });
});

describe("the receipt's vat", () => {
  it("is the block, or pending, and nothing else", () => {
    expect(ok(ReceiptVat, block)).toBe(true);
    expect(ok(ReceiptVat, { status: "pending" })).toBe(true);
    expect(ok(ReceiptVat, { status: "done" })).toBe(false);
    expect(ok(ReceiptVat, { status: "pending", version: 1 })).toBe(false);
  });
  it("holds an outcome of the six, a row of 1 to 13, and the note", () => {
    for (const outcome of [
      "domestic",
      "reverse_charge",
      "taxed_in_customer_country",
      "taxed_in_supplier_country",
      "not_checked",
      "needs_review",
    ])
      expect(ok(VatInfo, { ...block, outcome }), outcome).toBe(true);
    for (const bad of [
      { outcome: "compliant" },
      { outcome: "valid_for_tax" },
      { rule_row: 0 },
      { rule_row: 14 },
      { version: 0 },
    ])
      expect(ok(VatInfo, { ...block, ...bad }), JSON.stringify(bad)).toBe(false);
    expect(ok(VatInfo, without(block, "note"))).toBe(false);
    expect(ok(VatInfo, { ...block, note: "an invoice" })).toBe(false);
  });
  it("keeps the rate, the tax and the amount as strings, never numbers", () => {
    const taxed = {
      ...block,
      outcome: "taxed_in_customer_country",
      rule_row: 10,
      taxed_in: "DE",
      rate: "0.19",
      tax_exact: "19000000",
      tax_display: "19.00 EUR",
    };
    expect(ok(VatInfo, taxed)).toBe(true);
    for (const bad of [
      { rate: 0.19 },
      { rate: "19%" },
      { rate: ".19" },
      { net_amount: 100 },
      { tax_exact: 19 },
    ])
      expect(ok(VatInfo, { ...taxed, ...bad }), JSON.stringify(bad)).toBe(false);
  });
  it("takes tax_exact as a canonical non-negative exact string in micro-units, nothing else", () => {
    const taxed = { ...block, rate: "0.23", net_amount: "1000001", tax_exact: "230000.23" };
    expect(ok(VatInfo, taxed)).toBe(true);
    expect(ok(VatInfo, { ...taxed, tax_exact: "7/3" })).toBe(true);
    for (const bad of ["230000.230", "1e3", "0.5/1", "-1", "6/3", "01", ".5", "1.", "", 230000.23])
      expect(ok(VatInfo, { ...taxed, tax_exact: bad }), String(bad)).toBe(false);
  });
  it("takes a VAT number in capitals only, as VIES spells it", () => {
    for (const id of ["DE123456789", "EL123456789", "ATU12345678", "IE1234567WA", "FRAB123456789"])
      expect(ok(VatFacts, { ...facts, customer_vat_id: id }), id).toBe(true);
    for (const id of ["de123456789", "DE12345678a", "DE123.456"])
      expect(ok(VatFacts, { ...facts, customer_vat_id: id }), id).toBe(false);
  });
  it("lists the two candidate rates of row 13, at most two", () => {
    const rate = { country: "DE", rate: "0.19" };
    expect(
      ok(VatInfo, {
        ...block,
        outcome: "needs_review",
        rule_row: 13,
        candidate_rates: [rate, { country: "PL", rate: "0.23" }],
      }),
    ).toBe(true);
    expect(ok(VatInfo, { ...block, candidate_rates: [rate, rate, rate] })).toBe(false);
  });
  it("carries what VIES said, with no name or address", () => {
    expect(ok(VatInfo, { ...block, vies: null })).toBe(true);
    for (const extra of [{ name: "ACME" }, { address: "x" }, { vat_number: "DE1" }])
      expect(ok(VatInfo, { ...block, vies: { ...(block.vies as object), ...extra } })).toBe(false);
  });
  it("is closed", () => {
    for (const extra of [{ customer_vat_id: "DE1" }, { name: "x" }, { invoice_number: "1" }])
      expect(ok(VatInfo, { ...block, ...extra })).toBe(false);
  });
});

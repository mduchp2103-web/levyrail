import { describe, expect, it } from "vitest";
import { rowCost, rowCostParts } from "../src/Report.js";

describe("a row's cost as amount and kind (C9's nit on #1654)", () => {
  it("keeps pending and none whole, never 0, with no kind", () => {
    expect(rowCostParts({ state: "pending", amount: null })).toEqual({
      amount: "pending",
      kind: null,
    });
    expect(rowCostParts({ state: "not_applicable", amount: null })).toEqual({
      amount: "none",
      kind: null,
    });
  });

  it("gives each kind apart from the amount, and the joined words stay as they were", () => {
    const eur = (micros: string, self = "0") => ({
      amount_micros: micros,
      currency: "EUR",
      self_reported_micros: self,
    });
    expect(rowCostParts({ state: "reconciled", amount: eur("420000") })).toEqual({
      amount: "0.42 EUR",
      kind: "checked against a provider's bill",
    });
    expect(rowCostParts({ state: "metered", amount: eur("1500000", "250000") })).toEqual({
      amount: "1.50 EUR",
      kind: "metered (0.25 EUR self-reported)",
    });
    expect(rowCost({ state: "metered", amount: eur("1500000") })).toBe("1.50 EUR, metered");
  });
});

import { describe, expect, it } from "vitest";
import type { BudgetStatus } from "../src/budget.js";
import { formatSpend } from "../src/overview-stats.js";

// Walk 19: the Spent card showed only settled spend. With 3.00 held and nothing settled it read
// "0.00 USD of 50.00 USD budget" (hard rule 7: pending is never shown as 0), and a blocked or
// overdrawn budget looked like money was left.
const budget = (over: Partial<BudgetStatus>): BudgetStatus => ({
  budget_id: "00000000-0000-4000-8000-0000000000d1",
  currency: "USD",
  period: { start: "", end: "" },
  limit_micros: "50000000",
  spent_micros: "0",
  held_micros: "0",
  available_micros: "50000000",
  blocked: false,
  blocked_reason: null,
  ...over,
});

describe("the Spent card's hint", () => {
  it.each([
    ["USD", "3000000", "3.00 USD held, not settled yet"],
    ["EUR", "1", "0.01 EUR held, not settled yet"],
  ])("in %s says what is held, rounded up", (currency, held, said) => {
    const out = formatSpend(budget({ currency, held_micros: held }));
    expect(out?.value).toBe(`0.00 ${currency}`);
    expect(out?.hint).toBe(`of 50.00 ${currency} budget · ${said}`);
  });

  it("a blocked budget says new proposals are refused", () => {
    expect(formatSpend(budget({ blocked: true, blocked_reason: "overdrawn" }))?.hint).toBe(
      "of 50.00 USD budget · Blocked: new proposals are refused",
    );
  });

  it("spent plus held past the limit says both", () => {
    const out = formatSpend(
      budget({
        currency: "EUR",
        limit_micros: "7000000",
        spent_micros: "6400000",
        held_micros: "900000",
        available_micros: "-300000",
      }),
    );
    expect(out).toEqual({
      value: "6.40 EUR",
      hint: "of 7.00 EUR budget · 0.90 EUR held, not settled yet · Blocked: new proposals are refused",
    });
  });

  it("an unreadable held amount is null, never 0", () => {
    expect(formatSpend(budget({ held_micros: "1.5" }))).toBeNull();
  });

  it("nothing held and not blocked: as before", () => {
    expect(formatSpend(budget({ spent_micros: "12500000" }))).toEqual({
      value: "12.50 USD",
      hint: "of 50.00 USD budget",
    });
  });
});

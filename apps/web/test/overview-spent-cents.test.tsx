// The Overview's Spent card shows whole cents (C12, 7848328267): the spend rounded up, so it is
// never shown lower than it is, and the limit rounded down, so the budget is never shown higher.
// Rounding is done once, from the bigint, in @levyrail/money (hard rule 1). Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { BudgetStatus } from "../src/budget.js";
import { formatMicrosToCents } from "../src/money.js";
import { formatSpend } from "../src/overview-stats.js";
import { OverviewStats, type OverviewStatsApi } from "../src/OverviewStats.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const budget = (spent: string, limit: string): BudgetStatus => ({
  budget_id: "00000000-0000-4000-8000-0000000000f1",
  currency: "USD",
  period: { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" },
  limit_micros: limit,
  spent_micros: spent,
  held_micros: "0",
  available_micros: "0",
  blocked: false,
  blocked_reason: null,
});

describe("formatMicrosToCents", () => {
  it.each([
    ["1234567", "up", "1.24"],
    ["1230000", "up", "1.23"],
    ["1", "up", "0.01"],
    ["0", "up", "0.00"],
    ["49999999", "down", "49.99"],
    ["50000000", "down", "50.00"],
    ["123456789012345678901234567890", "up", "123456789012345678901234.57"],
  ] as const)("%s rounded %s is %s", (micros, mode, text) => {
    expect(formatMicrosToCents(micros, mode)).toBe(text);
  });

  it.each(["", "1.5", "abc", "1e6"])("%j is not an amount", (micros) => {
    expect(formatMicrosToCents(micros, "up")).toBeNull();
  });
});

describe("formatSpend", () => {
  it("the spend rounds up and the limit down, both in cents", () => {
    expect(formatSpend(budget("1234567", "49999999"))).toEqual({
      value: "1.24 USD",
      hint: "of 49.99 USD budget",
    });
  });

  it("an amount it cannot read is null, never 0", () => {
    expect(formatSpend(budget("x", "50000000"))).toBeNull();
    expect(formatSpend(budget("1", "x"))).toBeNull();
  });
});

describe.each([
  [ORG_A, "1234567", "1.24 USD"],
  [ORG_B, "12345001", "12.35 USD"],
])("the Spent card (%s)", (_org, spent, shown) => {
  it(`shows ${shown}, of the budget in cents`, async () => {
    const api: OverviewStatsApi = {
      verifiedRates: () => new Promise<never>(() => undefined),
      listActions: () => Promise.resolve({ data: [] as ActionStatus[], next_cursor: null }),
      getBudget: () => Promise.resolve(budget(spent, "50000000")),
    };
    render(<OverviewStats api={api} now={() => new Date("2026-12-18T03:40:00Z")} />);
    const card = screen.getByRole("group", { name: "Spent" });
    expect(await within(card).findByText(shown)).toBeTruthy();
    within(card).getByText("of 50.00 USD budget");
  });
});

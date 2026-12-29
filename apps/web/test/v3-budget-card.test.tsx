// Budgets in one card (web-v3, coordinator 8113982825 item 1): what is left, large, to the cent
// and never above the exact amount; "<spent> of <limit> <currency> spent" with spent rounded up and
// the limit down (hard rule 1: rounding only for display, in @levyrail/money); the exact amounts
// stay in the rows. Two tenants (rule 16).
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Budget } from "../src/Budget.js";
import type { BudgetStatus } from "../src/budget.js";

afterEach(cleanup);

const period = { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" };
const base: BudgetStatus = {
  budget_id: "00000000-0000-4000-8000-0000000000a1",
  currency: "USD",
  period,
  limit_micros: "50000000",
  spent_micros: "1234567",
  held_micros: "250000",
  available_micros: "48515433",
  blocked: false,
  blocked_reason: null,
};
const CASES: [string, BudgetStatus, string, string, string][] = [
  ["a", base, "48.51", "USD left", "1.24 of 50.00 USD spent"],
  [
    "b",
    {
      ...base,
      budget_id: "00000000-0000-4000-8000-0000000000b1",
      currency: "EUR",
      limit_micros: "7009999",
      spent_micros: "6999999",
      held_micros: "0",
      available_micros: "10000",
    },
    "0.01",
    "EUR left",
    "7.00 of 7.00 EUR spent",
  ],
];

describe.each(CASES)("the budget card (org %s)", (_org, budget, left, unit, spentOf) => {
  it("leads with what is left, then spent of limit, and keeps the exact rows", async () => {
    render(<Budget api={{ getBudget: () => Promise.resolve(budget) }} />);
    const amount = await screen.findByText(left);
    expect(amount.className).toBe("budget-left-amount");
    expect(amount.parentElement?.textContent).toBe(`${left} ${unit}`);
    expect(screen.getByText(spentOf)).toBeTruthy();
    // The exact amount is still in its row.
    const rows = screen.getByTestId("budget");
    expect(rows.closest(".budget-card")).not.toBeNull();
    expect(rows.textContent).toContain(
      budget.available_micros === "10000" ? "0.01 EUR" : "48.515433 USD",
    );
  });
});

it("an amount that is not one draws no headline; its row says so", async () => {
  render(
    <Budget api={{ getBudget: () => Promise.resolve({ ...base, available_micros: "4.2" }) }} />,
  );
  expect(await screen.findByText("not a valid amount USD")).toBeTruthy();
  expect(document.querySelector(".budget-headline")).toBeNull();
});

it.each([
  ["a", "USD", "-3000000", "3.00"],
  ["b", "EUR", "-2000001", "2.01"],
])(
  "overdrawn (org %s), the headline says by how much, rounded up, never a negative left",
  async (_org, currency, available, by) => {
    render(
      <Budget
        api={{
          getBudget: () =>
            Promise.resolve({ ...base, currency, available_micros: available, blocked: true }),
        }}
      />,
    );
    const amount = await screen.findByText(by);
    expect(amount.parentElement?.textContent).toBe(`${by} ${currency} over the limit`);
    expect(document.querySelector(".budget-headline")?.textContent).not.toContain("-");
  },
);

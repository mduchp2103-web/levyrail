import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem } from "../src/api.js";
import { Budget } from "../src/Budget.js";
import type { BudgetApi, BudgetStatus } from "../src/budget.js";

afterEach(cleanup);

const eur: BudgetStatus = {
  budget_id: "00000000-0000-4000-8000-0000000000b1",
  currency: "EUR",
  period: { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" },
  limit_micros: "7000000",
  spent_micros: "1",
  held_micros: "0",
  available_micros: "6999999",
  blocked: false,
  blocked_reason: null,
};
const refuse = (status: number, code: string) => Promise.reject(new ApiProblem({ status, code }));

describe("the currency of the budget screen (C4 nits of #761)", () => {
  it("'Try again' after a currency was chosen reads that currency, not the 400 question", async () => {
    let eurReads = 0;
    const getBudget = vi.fn<BudgetApi["getBudget"]>((currency) => {
      if (currency === undefined) return refuse(400, "validation_failed");
      eurReads += 1;
      return eurReads === 1 ? Promise.reject(new Error("network")) : Promise.resolve(eur);
    });
    render(<Budget api={{ getBudget }} />);
    fireEvent.change(await screen.findByLabelText("Currency"), { target: { value: "eur" } });
    fireEvent.click(screen.getByRole("button", { name: "Show this budget" }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByTestId("budget");
    expect(getBudget.mock.calls.map(([c]) => c)).toEqual([undefined, "EUR", "EUR"]);
  });

  it("a currency with no budget offers the form again, and another one can be read", async () => {
    const getBudget = vi.fn<BudgetApi["getBudget"]>((currency) =>
      currency === undefined
        ? refuse(400, "validation_failed")
        : currency === "EUR"
          ? Promise.resolve(eur)
          : refuse(404, "not_found"),
    );
    render(<Budget api={{ getBudget }} />);
    fireEvent.change(await screen.findByLabelText("Currency"), { target: { value: "JPY" } });
    fireEvent.click(screen.getByRole("button", { name: "Show this budget" }));
    await screen.findByText("No budget found for this workspace in this currency.");
    await screen.findByText("There is no JPY budget. Choose another currency.");
    fireEvent.change(screen.getByLabelText("Currency"), { target: { value: "EUR" } });
    fireEvent.click(screen.getByRole("button", { name: "Show this budget" }));
    await screen.findByTestId("budget");
  });

  it("with no currency chosen, a 404 is the plain message without a form", async () => {
    render(<Budget api={{ getBudget: () => refuse(404, "not_found") }} />);
    await screen.findByText("No budget found for this workspace in this currency.");
    expect(screen.queryByLabelText("Currency")).toBeNull();
  });
});

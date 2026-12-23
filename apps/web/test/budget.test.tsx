import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiProblem, type ApiClient } from "../src/api.js";
import { Budget } from "../src/Budget.js";
import { createBudgetApi, type BudgetApi, type BudgetStatus } from "../src/budget.js";
import { FAKE_NOTICE, createFakeClient } from "../src/dev/fake-client.js";
import { Root } from "../src/Root.js";

afterEach(cleanup);

const period = { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" };
const budgetA: BudgetStatus = {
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
const budgetB: BudgetStatus = {
  ...budgetA,
  budget_id: "00000000-0000-4000-8000-0000000000b1",
  currency: "EUR",
  limit_micros: "7000000",
  spent_micros: "6999999",
  held_micros: "0",
  available_micros: "1",
};
const problem = (status: number, code: string) => new ApiProblem({ status, code });
const ok = (b: BudgetStatus): BudgetApi => ({ getBudget: () => Promise.resolve(b) });

describe("the budget screen", () => {
  it("shows exact amounts, and a second tenant sees none of the first one's", async () => {
    const first = render(<Budget api={ok(budgetA)} />);
    const a = await screen.findByTestId("budget");
    expect(a.textContent).toContain("50.00 USD");
    expect(a.textContent).toContain("1.234567 USD");
    expect(a.textContent).toContain("0.25 USD"); // held: reserved, shown on its own line
    expect(a.textContent).toContain("48.515433 USD");
    first.unmount();
    render(<Budget api={ok(budgetB)} />);
    const b = await screen.findByTestId("budget");
    expect(b.textContent).toContain("6.999999 EUR");
    expect(b.textContent).toContain("0.000001 EUR");
    for (const fromA of ["USD", "1.234567", "48.515433"])
      expect(b.textContent).not.toContain(fromA);
  });

  it("keeps every digit of an amount past what a JS number holds, and shows a held zero as an amount", async () => {
    render(
      <Budget
        api={ok({
          ...budgetA,
          limit_micros: "9007199254740993000000",
          spent_micros: "9007199254740993",
          held_micros: "0",
          available_micros: "9007199254740992990992",
        })}
      />,
    );
    const t = (await screen.findByTestId("budget")).textContent;
    expect(t).toContain("9007199254740993.00 USD"); // limit
    expect(t).toContain("9007199254.740993 USD");
    expect(t).toContain("9007199254740992.990992 USD");
    expect(t).toContain("0.00 USD"); // held 0 is shown as an amount, not left out
  });

  it("says when new proposals are refused and why", async () => {
    render(<Budget api={ok({ ...budgetA, blocked: true, blocked_reason: "limit_reached" })} />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "New proposals are refused for this budget: limit_reached.",
    );
  });

  it("says so when the budget is overdrawn: available below zero is not hidden", async () => {
    render(<Budget api={ok({ ...budgetA, available_micros: "-500000" })} />);
    expect((await screen.findByTestId("budget")).textContent).toContain("-0.50 USD");
    expect((await screen.findByRole("alert")).textContent).toContain("overdrawn");
  });

  it("no budget is said, not shown as zeros", async () => {
    render(<Budget api={{ getBudget: () => Promise.reject(problem(404, "not_found")) }} />);
    await screen.findByText("No budget found for this workspace in this currency.");
    expect(screen.queryByTestId("budget")).toBeNull();
  });

  it("a failed read shows no figures and can be tried again", async () => {
    const getBudget = vi
      .fn<BudgetApi["getBudget"]>()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValue(budgetA);
    render(<Budget api={{ getBudget }} />);
    await screen.findByRole("alert");
    expect(screen.queryByTestId("budget")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByTestId("budget");
    expect(getBudget).toHaveBeenCalledTimes(2);
  });

  it("with more than one budget it asks for the currency and reads that one", async () => {
    const getBudget = vi.fn<BudgetApi["getBudget"]>((currency) =>
      currency === undefined
        ? Promise.reject(problem(400, "validation_failed"))
        : Promise.resolve(budgetB),
    );
    render(<Budget api={{ getBudget }} />);
    const button = await screen.findByRole("button", { name: "Show this budget" });
    expect(button).toHaveProperty("disabled", true);
    fireEvent.change(screen.getByLabelText("Currency"), { target: { value: "eur" } });
    fireEvent.click(button);
    await screen.findByTestId("budget");
    expect(getBudget).toHaveBeenLastCalledWith("EUR");
  });
});

describe("createBudgetApi", () => {
  const seen: string[] = [];
  const client: ApiClient = {
    resetScope: () => undefined,
    request: (method, path) => {
      seen.push(`${method} ${path}`);
      return Promise.resolve(budgetA as never);
    },
  };
  it("reads /v1/budget, with the currency only when one is given", async () => {
    const api = createBudgetApi(client);
    await api.getBudget();
    await api.getBudget("EUR");
    expect(seen).toEqual(["GET /v1/budget", "GET /v1/budget?currency=EUR"]);
  });
});

describe("the route", () => {
  it("/budget opens the screen and the navigation links to it", async () => {
    window.history.replaceState(null, "", "/budgets");
    render(
      <Root
        client={createFakeClient()}
        notice={FAKE_NOTICE}
        humanCheck={() => Promise.reject(new Error("unused"))}
      />,
    );
    await screen.findByRole("heading", { level: 1, name: "Budget" });
    await waitFor(() => {
      expect(screen.getByTestId("budget").textContent).toContain("48.515433 USD");
    });
    expect(screen.getByRole("link", { name: "Budgets" }).getAttribute("href")).toBe("/budgets");
  });
});

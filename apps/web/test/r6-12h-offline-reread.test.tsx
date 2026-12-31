// R6-12h (C12, ops #2 8134095469; words C9 8149089904): after a failed read the page stayed on
// "Could not read …" until Try again, even once the network was back, and never said the device
// was offline. Now, while offline, the alert says so, and the page reads again by itself when the
// connection comes back. Two workspaces, two budgets.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Budget } from "../src/Budget.js";
import type { BudgetApi, BudgetStatus } from "../src/budget.js";
import { LoadFailed } from "../src/PageState.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const OFFLINE = "You are offline. This page reads again when the connection is back.";
const OFFLINE_NO_RETRY = "You are offline. Reload the page when the connection is back.";

function offline(on: boolean) {
  vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(!on);
  act(() => {
    window.dispatchEvent(new Event(on ? "offline" : "online"));
  });
}

const period = { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" };
const WORKSPACES: readonly { name: string; budget: BudgetStatus }[] = [
  {
    name: "workspace A",
    budget: {
      budget_id: "00000000-0000-4000-8000-0000000000a1",
      currency: "USD",
      period,
      limit_micros: "50000000",
      spent_micros: "1234567",
      held_micros: "250000",
      available_micros: "48515433",
      blocked: false,
      blocked_reason: null,
    },
  },
  {
    name: "workspace B",
    budget: {
      budget_id: "00000000-0000-4000-8000-0000000000b1",
      currency: "EUR",
      period,
      limit_micros: "7000000",
      spent_micros: "6999999",
      held_micros: "0",
      available_micros: "1",
      blocked: false,
      blocked_reason: null,
    },
  },
];

describe.each(WORKSPACES)("the budget of $name, read while offline", ({ budget }) => {
  it("says the device is offline, then reads again by itself when the connection is back", async () => {
    const getBudget = vi
      .fn<BudgetApi["getBudget"]>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(budget);
    offline(true);
    render(<Budget api={{ getBudget }} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(OFFLINE);
    expect(getBudget).toHaveBeenCalledTimes(1);
    offline(false);
    await screen.findByTestId("budget");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(getBudget).toHaveBeenCalledTimes(2);
  });
});

describe("LoadFailed", () => {
  it("online: no offline words, and coming online again does not read twice", () => {
    const onRetry = vi.fn();
    offline(false);
    render(<LoadFailed onRetry={onRetry}>Could not read the list.</LoadFailed>);
    expect(screen.getByRole("alert").textContent).not.toContain("offline");
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("without a retry it asks for a reload, and reads nothing by itself", () => {
    offline(true);
    render(<LoadFailed>Could not read the list.</LoadFailed>);
    expect(screen.getByRole("alert").textContent).toContain(OFFLINE_NO_RETRY);
    offline(false);
    expect(screen.getByRole("alert").textContent).not.toContain("offline");
  });

  it("goes offline after the failure: the words come, and the retry follows the return", () => {
    const onRetry = vi.fn();
    offline(false);
    render(<LoadFailed onRetry={onRetry}>Could not read the list.</LoadFailed>);
    offline(true);
    expect(screen.getByRole("alert").textContent).toContain(OFFLINE);
    offline(false);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

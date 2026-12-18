import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import type { BudgetStatus } from "../src/budget.js";
import { OverviewStats, type OverviewStatsApi } from "../src/OverviewStats.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import type { VerifiedRates } from "../src/verified-rate.js";
import { ORG_A, ORG_B } from "./fixtures.js";

const now = () => new Date("2026-12-18T03:40:00Z");
const budget = (spent: string): BudgetStatus => ({
  budget_id: "00000000-0000-4000-8000-0000000000f1",
  currency: "USD",
  period: { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" },
  limit_micros: "50000000",
  spent_micros: spent,
  held_micros: "0",
  available_micros: "0",
  blocked: false,
  blocked_reason: null,
});
const notFound = () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" }));

/** One org's answers: `pending` PENDING rows, `more` pages after them, its spend. */
function orgApi(
  pending: number,
  more: boolean,
  spent: string,
  rates?: VerifiedRates,
): OverviewStatsApi {
  return {
    verifiedRates: () => (rates ? Promise.resolve(rates) : notFound()),
    listActions: () =>
      Promise.resolve({
        data: Array.from({ length: pending }, () => ({}) as ActionStatus),
        next_cursor: more ? "c" : null,
      }),
    getBudget: () => Promise.resolve(budget(spent)),
  };
}
const card = (label: string) => screen.getByRole("group", { name: label });

afterEach(cleanup);

describe("Overview KPI cards", () => {
  it.each([
    [ORG_A, orgApi(50, true, "12500000"), "50+", "12.50 USD"],
    [ORG_B, orgApi(2, false, "0"), "2", "0.00 USD"],
  ])("org %s sees only its own queue and spend", async (_org, api, waiting, spent) => {
    render(<OverviewStats api={api} now={now} />);
    expect(await within(card("Waiting for you")).findByText(waiting)).toBeTruthy();
    expect(await within(card("Spent")).findByText(spent)).toBeTruthy();
    within(card("Spent")).getByText("of 50.00 USD budget");
  });

  it("shows — with the reason when the verified-rate route is not served, never 0", async () => {
    render(<OverviewStats api={orgApi(0, false, "0")} now={now} />);
    for (const label of ["Actions, 7 days", "Verified, 7 days"]) {
      const c = card(label);
      expect(await within(c).findByText("—")).toBeTruthy();
      expect(within(c).getByText("Not available").getAttribute("title")).toBe(
        "This figure could not be read just now.",
      );
      expect(within(c).queryByText("0")).toBeNull();
    }
  });

  it("says Pending, not 0, for a spend it cannot read", async () => {
    render(<OverviewStats api={orgApi(0, false, "bad")} now={now} />);
    expect(await within(card("Spent")).findByText("Pending")).toBeTruthy();
  });

  it("draws the week and the rate when the route answers", async () => {
    const rates: VerifiedRates = {
      window: { since: "2026-12-17T00:00:00Z", until: "2026-12-18T00:00:00Z" },
      agents: [
        {
          agent_id: "00000000-0000-4000-8000-0000000000c1",
          agent_name: "Writer",
          proposed: 2,
          sandbox: 0,
          finished: 2,
          verified_rate_bp: null,
          denied_by_policy: 0,
          rejected: 0,
          invalidated: 0,
          lapsed: 0,
          pending: 0,
          execution_failed: 0,
          unknown: 1,
          verification_failed: 0,
          verified: 1,
          not_checked: 0,
        },
      ],
    };
    render(<OverviewStats api={orgApi(0, false, "0", rates)} now={now} />);
    expect(await within(card("Actions, 7 days")).findByText("14")).toBeTruthy();
    within(card("Verified, 7 days")).getByText("50.0 %");
    within(card("Verified, 7 days")).getByRole("img", { name: /50.0 %/ });
  });

  it("a failed budget or queue read says it could not be read, not that the API lacks it (C9 S2)", async () => {
    const api: OverviewStatsApi = {
      ...orgApi(0, false, "0"),
      listActions: () => Promise.reject(new Error("offline")),
      getBudget: () => Promise.reject(new Error("offline")),
    };
    render(<OverviewStats api={api} now={now} />);
    for (const label of ["Waiting for you", "Spent"]) {
      const c = card(label);
      const why = await within(c).findByText("Not available");
      expect(why.getAttribute("title")).toBe("This figure could not be read just now.");
      expect(within(c).queryByText("0")).toBeNull();
    }
  });
});

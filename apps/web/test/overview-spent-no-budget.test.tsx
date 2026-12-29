// The Overview's Spent card when the budget read answers, but with no single budget: a
// workspace with none gets 404 not_found, one with budgets in two currencies 400 validation_failed
// (api-spec §4 budgets). Those are answers, not faults: the card says which, with a way to Budgets,
// instead of "could not be read just now" on every load (C7, ops #5 8061510382). Any other error
// still reads as not read, and no amount is ever shown as 0 (hard rule 7). Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ApiProblem } from "../src/api.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import { OverviewStats, type OverviewStatsApi } from "../src/OverviewStats.js";
import { BUDGETS_PATH } from "../src/routes.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const api = (refusal: Error): OverviewStatsApi => ({
  verifiedRates: () => new Promise<never>(() => undefined),
  listActions: () => Promise.resolve({ data: [] as ActionStatus[], next_cursor: null }),
  getBudget: () => Promise.reject(refusal),
});
const card = () => screen.getByRole("group", { name: "Spent" });

describe.each([ORG_A, ORG_B])("the Spent card (%s)", () => {
  it("no budget (404 not_found): says so, links to Budgets, and is not a fault", async () => {
    render(
      <OverviewStats
        api={api(new ApiProblem({ status: 404, code: "not_found" }))}
        now={() => new Date("2026-12-18T03:40:00Z")}
      />,
    );
    expect(await within(card()).findByText("No budget set")).toBeTruthy();
    const link = within(card()).getByRole("link", { name: "Set one in Budgets" });
    expect(link.getAttribute("href")).toBe(BUDGETS_PATH);
    expect(card().textContent).not.toMatch(/could not be read|0\.00/);
  });

  it("budgets in two currencies (400 validation_failed): says so and links to Budgets", async () => {
    render(
      <OverviewStats
        api={api(new ApiProblem({ status: 400, code: "validation_failed" }))}
        now={() => new Date("2026-12-18T03:40:00Z")}
      />,
    );
    expect(await within(card()).findByText("Several budgets")).toBeTruthy();
    const link = within(card()).getByRole("link", { name: "One per currency: see Budgets" });
    expect(link.getAttribute("href")).toBe(BUDGETS_PATH);
    expect(card().textContent).not.toMatch(/could not be read|0\.00/);
  });

  it.each([
    ["a network error", new TypeError("network")],
    ["a 500", new ApiProblem({ status: 500, code: "internal" })],
    ["a 403", new ApiProblem({ status: 403, code: "insufficient_role" })],
  ])("%s still reads as not read, never 0", async (_name, err) => {
    render(<OverviewStats api={api(err)} now={() => new Date("2026-12-18T03:40:00Z")} />);
    expect(await within(card()).findByText(/could not be read just now/)).toBeTruthy();
    expect(within(card()).queryByRole("link")).toBeNull();
    expect(card().textContent).not.toMatch(/0\.00/);
  });
});

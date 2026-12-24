// Third first-user walk (24/12, finding 6): on a phone the Overview's "Not available" kept its
// reason in a title, which a touch cannot read. The reason is now visible text after the abbr
// (C12, 8018237785, option b): "Not available: could not be read just now". The abbr and its
// title stay as merged tests pin them. The review line of "Waiting for you" says it the same way.
// Two orgs.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ActionStatus } from "../src/levyrail-api.js";
import { OverviewStats, type OverviewStatsApi } from "../src/OverviewStats.js";
import type { ActionListQuery } from "../src/planned.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const now = () => new Date("2026-12-18T03:40:00Z");
const down = () => Promise.reject(new Error("offline"));
const page = (n: number) =>
  Promise.resolve({
    data: Array.from({ length: n }, () => ({}) as ActionStatus),
    next_cursor: null,
  });
const allDown: OverviewStatsApi = { verifiedRates: down, getBudget: down, listActions: down };
const reviewDown: OverviewStatsApi = {
  verifiedRates: down,
  getBudget: down,
  listActions: (q?: ActionListQuery) => (q?.execution_status === "UNKNOWN" ? down() : page(2)),
};
const hint = (label: string) =>
  screen.getByRole("group", { name: label }).querySelector(".lr-stat-hint");

describe.each([ORG_A, ORG_B])("org %s", () => {
  it("a figure that could not be read says why in visible text, the abbr kept", async () => {
    render(<OverviewStats api={allDown} now={now} />);
    await screen.findAllByText("Not available");
    for (const label of ["Actions, 7 days", "Verified, 7 days", "Waiting for you", "Spent"]) {
      const h = hint(label);
      expect(h?.textContent).toBe("Not available: could not be read just now");
      expect(
        within(h as HTMLElement)
          .getByText("Not available")
          .getAttribute("title"),
      ).toBe("This figure could not be read just now.");
    }
  });

  it("a review count that could not be read says why the same way", async () => {
    render(<OverviewStats api={reviewDown} now={now} />);
    await screen.findByText("Review count not available");
    expect(hint("Waiting for you")?.textContent).toBe(
      "Review count not available: could not be read just now",
    );
  });
});

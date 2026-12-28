// The owner's service totals, part 1 (ops #5 8137919352, 8137951338): how the page reads the
// answer of `GET /v1/owner/totals` (the shape of 8138289420, kept in 8142937627 item 3) and the
// figures of a range of 7, 30 or 90 days, with the rule of 20 for shares; and LineChart's
// `fromFirst` for a running total. The page itself is part 2. The figures are made up.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { figures, readTotals, shareOf } from "../src/owner/totals.js";
import { LineChart } from "../src/v3/charts.js";
import { sample } from "./owner-sample.js";

afterEach(cleanup);

describe("the answer's shape", () => {
  it("reads the proposed shape", () => {
    expect(readTotals(JSON.parse(JSON.stringify(sample())))).not.toBeNull();
  });
  it.each([
    ["no days", { ...sample(), days: [] }],
    [
      "a count that is not a whole number",
      { ...sample(), now: { ...sample().now, accounts: 1.5 } },
    ],
    ["a negative count", { ...sample(), funnel: { ...sample().funnel, first_check: -1 } }],
    ["a count as a string", { ...sample(), apart: { ...sample().apart, checks: "3" } }],
    ["a missing part", { ...sample(), sources: undefined }],
    ["a bad day", { ...sample(), days: [{ ...sample().days[0], day: "28 Dec" }] }],
    [
      "a missing day",
      { ...sample(), days: sample().days.filter((_, i, all) => i !== all.length - 3) },
    ],
    ["days in the wrong order", { ...sample(), days: [...sample().days].reverse() }],
    ["the same day twice", { ...sample(), days: [...sample().days, sample().days.at(-1)] }],
    [
      "a day that is not on the calendar",
      { ...sample(), days: [{ ...sample().days[0], day: "2026-02-30" }, sample().days[1]] },
    ],
  ])("refuses %s", (_name, body) => {
    expect(readTotals(body)).toBeNull();
  });
});

describe("the figures of a range", () => {
  it("adds the range's days, and the last 7 for the change", () => {
    const f = figures(sample(), 30);
    expect(f.days).toHaveLength(30);
    expect(f.checks).toBe(30 * 13);
    expect(f.checksWeek).toBe(7 * 13);
    expect(f.signed).toBe(270);
    expect(f.accountsWeek).toBe(7);
    expect(f.accountsRange).toBe(29);
  });
  it("takes the source's window of the range, leaves a source with 0 out, largest first", () => {
    expect(figures(sample(), 7).sources).toEqual([
      { source: "notion", checks: 70 },
      { source: "wordpress", checks: 21 },
    ]);
    expect(figures(sample(), 90).sourcesTotal).toBe(1170);
  });
  it("shows a share only from a base of 20", () => {
    expect(shareOf(3, 19)).toBeNull();
    expect(shareOf(5, 20)).toBe("25%");
  });
});

describe("LineChart's fromFirst, for a running total", () => {
  const days = ["2026-11-29", "2026-12-13", "2026-12-28"];
  it("draws from the first value and writes both end values under the line", () => {
    render(
      <LineChart title="Accounts" days={days} values={[119, 130, 145]} height={120} fromFirst />,
    );
    const fig = screen.getByRole("figure", { name: "Accounts" });
    expect(fig.querySelector(".v3-chart-ends")?.textContent).toBe("29 Nov · 11928 Dec · 145");
    // The first day sits on the bottom edge (y = height − pad), not part-way up from 0.
    expect(fig.querySelector("path")?.getAttribute("d")).toMatch(/^M0\.0 118\.0 /);
  });
  it("without it, draws from 0 and writes the days only, as before", () => {
    render(<LineChart title="Accounts" days={days} values={[119, 130, 145]} height={120} />);
    const fig = screen.getByRole("figure", { name: "Accounts" });
    expect(fig.querySelector(".v3-chart-ends")?.textContent).toBe("29 Nov28 Dec");
    expect(fig.querySelector("path")?.getAttribute("d")).not.toMatch(/^M0\.0 118\.0 /);
  });
});

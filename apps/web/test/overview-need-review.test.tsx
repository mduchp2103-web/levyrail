// Second first-user walk (23/12, judgement call 1; C12 8011763923): an action whose outcome is
// UNKNOWN needs a person (hard rule 5), yet "Waiting for you" counted PENDING only. The card now
// says how many need review, on its own line in the warning tone, not merged into the pending
// number. A failed read of them says nothing rather than 0; with none, the hint stays "now".
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ActionStatus } from "../src/levyrail-api.js";
import { OverviewStats, type OverviewStatsApi } from "../src/OverviewStats.js";
import type { ActionListQuery } from "../src/planned.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const now = () => new Date("2026-12-18T03:40:00Z");
const page = (n: number, more = false) =>
  Promise.resolve({
    data: Array.from({ length: n }, () => ({}) as ActionStatus),
    next_cursor: more ? "c" : null,
  });

function orgApi(pending: number, unknown: number | "fails", more = false): OverviewStatsApi {
  return {
    verifiedRates: () => Promise.reject(new Error("not served")),
    getBudget: () => Promise.reject(new Error("not served")),
    listActions: (q?: ActionListQuery) =>
      q?.execution_status === "UNKNOWN"
        ? unknown === "fails"
          ? Promise.reject(new Error("offline"))
          : page(unknown, more)
        : page(pending),
  };
}
const card = () => screen.getByRole("group", { name: "Waiting for you" });

describe.each([
  [ORG_A, 3, "3 need review"],
  [ORG_B, 1, "1 needs review"],
])("org %s", (_org, unknown, line) => {
  it("counts the actions whose outcome is unknown on their own line, in the warning tone", async () => {
    render(<OverviewStats api={orgApi(2, unknown)} now={now} />);
    const review = await within(card()).findByText(line);
    expect(review.classList.contains("lr-stat-review")).toBe(true);
    within(card()).getByText("2"); // the pending number is unchanged
  });
});

describe("the review line", () => {
  it("says 50+ when the API has more", async () => {
    render(<OverviewStats api={orgApi(0, 50, true)} now={now} />);
    await within(card()).findByText("50+ need review");
  });

  it("with none, the hint stays 'now'", async () => {
    render(<OverviewStats api={orgApi(2, 0)} now={now} />);
    await within(card()).findByText("now");
    expect(within(card()).queryByText(/review/)).toBeNull();
  });

  it("a failed read never looks like none: it says the count is not available, and why", async () => {
    render(<OverviewStats api={orgApi(2, "fails")} now={now} />);
    const why = await within(card()).findByText("Review count not available");
    expect(why.getAttribute("title")).toBe("This figure could not be read just now.");
    expect(within(card()).queryByText("now")).toBeNull();
  });

  it("a failed pending read does not hide a known review count", async () => {
    const api = orgApi(0, 2);
    render(
      <OverviewStats
        api={{
          ...api,
          listActions: (q) =>
            q?.execution_status === "UNKNOWN"
              ? api.listActions(q)
              : Promise.reject(new Error("offline")),
        }}
        now={now}
      />,
    );
    await within(card()).findByText("2 need review");
    within(card()).getByText("—");
  });

  it("asks for UNKNOWN only, one page", async () => {
    const asked: (ActionListQuery | undefined)[] = [];
    const api = orgApi(0, 0);
    render(
      <OverviewStats
        api={{
          ...api,
          listActions: (q) => {
            asked.push(q);
            return api.listActions(q);
          },
        }}
        now={now}
      />,
    );
    await within(card()).findByText("now");
    expect(asked).toContainEqual({ execution_status: "UNKNOWN", limit: 50 });
  });
});

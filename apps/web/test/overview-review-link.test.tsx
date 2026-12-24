// Third first-user walk (24/12): "3 need review" on the Overview named a list but did not lead to
// it. With the Activity page on, the line now links to its Needs review view (#2030); with it off,
// the line stays plain text, as nothing on Approvals filters to these actions. Two orgs.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActionStatus } from "../src/levyrail-api.js";
import { OverviewStats, type OverviewStatsApi } from "../src/OverviewStats.js";
import type { ActionListQuery } from "../src/planned.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

const now = () => new Date("2026-12-18T03:40:00Z");
const page = (n: number) =>
  Promise.resolve({
    data: Array.from({ length: n }, () => ({}) as ActionStatus),
    next_cursor: null,
  });
const orgApi = (unknown: number): OverviewStatsApi => ({
  verifiedRates: () => Promise.reject(new Error("not served")),
  getBudget: () => Promise.reject(new Error("not served")),
  listActions: (q?: ActionListQuery) =>
    q?.execution_status === "UNKNOWN" ? page(unknown) : page(2),
});
const card = () => screen.getByRole("group", { name: "Waiting for you" });

describe.each([
  [ORG_A, 3, "3 need review"],
  [ORG_B, 1, "1 needs review"],
])("org %s", (_org, unknown, line) => {
  it("with Activity on, the review line links to its Needs review view", async () => {
    vi.stubEnv("VITE_ACTIVITY", "1");
    render(<OverviewStats api={orgApi(unknown)} now={now} />);
    const link = await within(card()).findByRole("link", { name: line });
    expect(link.getAttribute("href")).toBe("/activity?view=review");
    expect(link.closest(".lr-stat-review")).not.toBeNull();
  });

  it("with Activity off, the line stays text", async () => {
    vi.stubEnv("VITE_ACTIVITY", "");
    render(<OverviewStats api={orgApi(unknown)} now={now} />);
    expect(await within(card()).findByText(line)).toBeTruthy();
    expect(within(card()).queryByRole("link")).toBeNull();
  });
});

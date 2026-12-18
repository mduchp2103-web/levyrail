// The verified sparkline keeps every day where it is (Codex V6, #1779): a day without finished
// actions is a gap (null), never dropped and never 0, and its words say so. Two workspaces.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { summarizeWeek } from "../src/overview-stats.js";
import { OverviewStats, type OverviewStatsApi } from "../src/OverviewStats.js";
import type { ActionStatus } from "../src/levyrail-api.js";
import type { AgentRate, VerifiedRates } from "../src/verified-rate.js";
import { ORG_A, ORG_B } from "./fixtures.js";

afterEach(cleanup);

const now = () => new Date("2026-12-18T03:40:00Z");
const agent = (id: string, verified: number, failed: number): AgentRate => ({
  agent_id: id,
  agent_name: id,
  proposed: verified + failed,
  sandbox: 0,
  finished: verified + failed,
  verified_rate_bp: null,
  denied_by_policy: 0,
  rejected: 0,
  invalidated: 0,
  lapsed: 0,
  pending: 0,
  execution_failed: failed,
  unknown: 0,
  verification_failed: 0,
  verified,
  not_checked: 0,
});
const day = (...agents: AgentRate[]): VerifiedRates => ({
  window: { since: "2026-12-12T00:00:00Z", until: "2026-12-13T00:00:00Z" },
  agents,
});

/** Seven days, oldest first: work on days 1, 2 and 7 only. */
const week = (id: string): VerifiedRates[] => [
  day(agent(id, 3, 1)),
  day(agent(id, 1, 1)),
  day(),
  day(),
  day(),
  day(),
  day(agent(id, 1, 0)),
];

function api(days: VerifiedRates[]): OverviewStatsApi {
  let i = 0;
  return {
    verifiedRates: () => Promise.resolve(days[i++] ?? day()),
    listActions: () => Promise.resolve({ data: [] as ActionStatus[], next_cursor: null }),
    getBudget: () => new Promise<never>(() => undefined),
  };
}

describe.each([
  [ORG_A, "agent-a"],
  [ORG_B, "agent-b"],
])("the verified sparkline's days (%s)", (_org, id) => {
  it("keeps seven positions, null where no action finished", () => {
    expect(summarizeWeek(week(id)).dailyBp).toEqual([7500n, 5000n, null, null, null, null, 10000n]);
  });

  it("the card's words name every day, the empty ones as such, and never as 0 %", async () => {
    render(<OverviewStats api={api(week(id))} now={now} />);
    const card = screen.getByRole("group", { name: "Verified, 7 days" });
    const line = await within(card).findByRole("img");
    expect(line.getAttribute("aria-label")).toBe(
      "Verified share per day: 75.0 %, 50.0 %, no finished actions, no finished actions, no finished actions, no finished actions, 100.0 %",
    );
    expect(line.getAttribute("aria-label")).not.toMatch(/\b0\.0 %/);
  });

  it("one day with finished actions draws no line", async () => {
    const one = [day(), day(), day(), day(), day(), day(), day(agent(id, 4, 0))];
    render(<OverviewStats api={api(one)} now={now} />);
    const card = screen.getByRole("group", { name: "Verified, 7 days" });
    await within(card).findByText("Fewer than 5 finished actions");
    expect(within(card).queryByRole("img")).toBeNull();
  });
});

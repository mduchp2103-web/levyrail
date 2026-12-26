import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityVerdicts, verdictDay } from "../src/ActivityVerdicts.js";
import type { AgentRate, VerifiedRates } from "../src/verified-rate.js";

/** Activity's verdicts a day: only from the API's daily totals, in its own classes. */
afterEach(cleanup);

const agent = (over: Partial<AgentRate>): AgentRate =>
  ({
    agent_id: "a",
    agent_name: "A",
    proposed: 0,
    sandbox: 0,
    finished: 0,
    verified_rate_bp: null,
    denied_by_policy: 0,
    rejected: 0,
    invalidated: 0,
    lapsed: 0,
    pending: 0,
    execution_failed: 0,
    unknown: 0,
    verification_failed: 0,
    verified: 0,
    not_checked: 0,
    ...over,
  }) as AgentRate;
const day = (since: string, agents: AgentRate[]): VerifiedRates => ({
  window: { since, until: since },
  agents,
});

describe("verdicts a day", () => {
  it("sums every agent; failed is verification plus execution failures", () => {
    expect(
      verdictDay(
        day("2026-12-25T00:00:00Z", [
          agent({ verified: 3, verification_failed: 1, unknown: 1 }),
          agent({ verified: 2, execution_failed: 2, not_checked: 1 }),
        ]),
      ),
    ).toEqual({
      day: "2026-12-25",
      counts: { verified: 5, not_checked: 1, failed: 3, unknown: 1 },
    });
  });

  it("reads seven daily windows and names the numbers in a table", async () => {
    const verifiedRates = vi.fn((w: { since: Date }) =>
      Promise.resolve(day(w.since.toISOString(), [agent({ verified: 1, unknown: 1 })])),
    );
    render(
      <ActivityVerdicts api={{ verifiedRates }} now={() => new Date("2026-12-26T12:00:00Z")} />,
    );
    const table = await screen.findByRole("table", { name: "Finished actions a day, 7 days" });
    expect(verifiedRates).toHaveBeenCalledTimes(7);
    expect(within(table).getByRole("row", { name: "26 Dec 1 0 0 1" })).toBeTruthy();
  });

  it("a week with no finished action says no data yet, not a row of zeros", async () => {
    const verifiedRates = () => Promise.resolve(day("2026-12-25T00:00:00Z", [agent({})]));
    render(
      <ActivityVerdicts api={{ verifiedRates }} now={() => new Date("2026-12-26T12:00:00Z")} />,
    );
    expect(await screen.findByText("No data yet")).toBeTruthy();
  });

  it("a failed read draws nothing", async () => {
    const verifiedRates = () => Promise.reject(new TypeError("network"));
    const { container } = render(
      <ActivityVerdicts api={{ verifiedRates }} now={() => new Date("2026-12-26T12:00:00Z")} />,
    );
    await vi.waitFor(() => {
      expect(container.querySelector(".activity-verdicts")).toBeNull();
    });
  });
});

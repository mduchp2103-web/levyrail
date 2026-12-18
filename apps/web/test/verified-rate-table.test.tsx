// The verified rate on the design system's table (C12's point 2 of 7822261225): on a phone each
// row is a block with its column names; a later read keeps the rows, marked busy and dimmed.
// Two tenants (rule 16), each with its own agent.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { VerifiedRate } from "../src/VerifiedRate.js";
import type { AgentRate, VerifiedRateApi, VerifiedRates } from "../src/verified-rate.js";

afterEach(cleanup);

const NOW = new Date("2026-12-16T10:00:00.000Z");
const WINDOW = { since: "2026-11-16T10:00:00Z", until: "2026-12-16T10:00:00Z" };

const agent = (agent_id: string, agent_name: string, verified: number): AgentRate => ({
  agent_id,
  agent_name,
  proposed: verified,
  denied_by_policy: 0,
  rejected: 0,
  invalidated: 0,
  lapsed: 0,
  pending: 0,
  execution_failed: 0,
  unknown: 0,
  verification_failed: 0,
  verified,
  not_checked: 0,
  sandbox: 0,
  finished: verified,
  verified_rate_bp: 10_000,
});

const ORGS: Record<"a" | "b", VerifiedRates> = {
  a: { window: WINDOW, agents: [agent("01900000-0000-7000-8000-0000000000a1", "Agent A", 6)] },
  b: { window: WINDOW, agents: [agent("01900000-0000-7000-8000-0000000000b1", "Agent B", 9)] },
};

const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));

describe("the verified rate on ui/Table", () => {
  for (const org of ["a", "b"] as const)
    it(`org ${org}: a stacked table, each value under its column's name`, async () => {
      const api: VerifiedRateApi = { verifiedRates: () => Promise.resolve(ORGS[org]) };
      render(<VerifiedRate api={api} now={() => NOW} />);
      await settle();
      const table = screen.getByRole("table");
      expect(table.className).toContain("lr-table--stack");
      const other = org === "a" ? "Agent B" : "Agent A";
      expect(screen.queryByText(other)).toBeNull();
      const row = screen.getByText(org === "a" ? "Agent A" : "Agent B").closest("tr");
      const labels = within(row as HTMLElement)
        .getAllByRole("cell")
        .map((c) => c.getAttribute("data-label"));
      expect(labels).toEqual(["Agent", "Verified rate", "All outcomes"]);
    });

  it("dims the rows it keeps while another period loads, and stops once it is read", async () => {
    let release: (v: VerifiedRates) => void = () => undefined;
    const answers = [
      Promise.resolve(ORGS.a),
      new Promise<VerifiedRates>((r) => {
        release = r;
      }),
    ];
    const api: VerifiedRateApi = {
      verifiedRates: () => answers.shift() ?? Promise.reject(new Error("no more")),
    };
    render(<VerifiedRate api={api} now={() => NOW} />);
    await settle();
    fireEvent.change(screen.getByRole("combobox", { name: "Period" }), { target: { value: "7" } });
    expect(screen.getByRole("table").className).toContain("lr-table--busy");
    release(ORGS.a);
    await settle();
    expect(screen.getByRole("table").className).not.toContain("lr-table--busy");
  });
});

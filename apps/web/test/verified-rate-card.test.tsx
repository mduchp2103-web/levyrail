// The verified rate laid out per spec v1 (C12's N1 and N2 on #1680): the intro prose is held to a
// readable measure, and the period select and the table sit in one flush ui/Card named "Agents".
// Two tenants (rule 16), each with its own agent.
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { VerifiedRate } from "../src/VerifiedRate.js";
import type { AgentRate, VerifiedRateApi, VerifiedRates } from "../src/verified-rate.js";

afterEach(cleanup);

const NOW = new Date("2026-12-16T10:00:00.000Z");
const WINDOW = { since: "2026-11-16T10:00:00Z", until: "2026-12-16T10:00:00Z" };
const agent = (agent_id: string, agent_name: string): AgentRate => ({
  agent_id,
  agent_name,
  proposed: 4,
  denied_by_policy: 0,
  rejected: 0,
  invalidated: 0,
  lapsed: 0,
  pending: 0,
  execution_failed: 0,
  unknown: 0,
  verification_failed: 0,
  verified: 4,
  not_checked: 0,
  sandbox: 0,
  finished: 4,
  verified_rate_bp: 10_000,
});
const ORGS: Record<"a" | "b", VerifiedRates> = {
  a: { window: WINDOW, agents: [agent("01900000-0000-7000-8000-0000000000a1", "Agent A")] },
  b: { window: WINDOW, agents: [agent("01900000-0000-7000-8000-0000000000b1", "Agent B")] },
};
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));

describe("the verified rate in a Card", () => {
  for (const org of ["a", "b"] as const)
    it(`org ${org}: the period and the table sit in one flush card named "Agents"`, async () => {
      const api: VerifiedRateApi = { verifiedRates: () => Promise.resolve(ORGS[org]) };
      render(<VerifiedRate api={api} now={() => NOW} />);
      await settle();
      const card = screen.getByRole("region", { name: "Agents" });
      expect(card.classList.contains("lr-card--flush")).toBe(true);
      expect(within(card).getByRole("combobox", { name: "Period" })).toBeTruthy();
      expect(within(card).getByRole("table")).toBeTruthy();
      expect(within(card).queryByText(org === "a" ? "Agent B" : "Agent A")).toBeNull();
    });

  it("holds the intro prose to a readable measure", async () => {
    const api: VerifiedRateApi = { verifiedRates: () => Promise.resolve(ORGS.a) };
    render(<VerifiedRate api={api} now={() => NOW} />);
    await settle();
    const intro = screen.getByText(/not a guarantee/).closest(".verified-rate-intro");
    expect(intro).not.toBeNull();
    expect(intro?.textContent).toMatch(/For each agent/);
  });
});

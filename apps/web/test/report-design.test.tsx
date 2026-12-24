// The monthly report on the design system (spec v1, Reports): a row of summary cards, each section
// in a Card, and the actions in a ui/Table that stacks on a phone with their outcome and evidence as
// pills. Two tenants (rule 16): org A has cost and a budget, org B has neither; nothing of one is
// shown for the other. Every figure stays the server's; amounts go through money (hard rule 1).
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Report } from "../src/Report.js";
import type { MonthlyReport, ReportRow } from "../src/report.js";

afterEach(cleanup);

const row = (n: number, agent: string, more: Partial<ReportRow> = {}): ReportRow => ({
  action_id: `00000000-0000-4000-8000-00000000000${String(n)}`,
  created_at: "2026-12-03T10:00:00Z",
  type: `http.request.${String(n)}`,
  target: "api.example.com",
  agent_name: agent,
  policy_decision: "REQUIRE_APPROVAL",
  approval: "approved",
  outcome: "SUCCEEDED",
  evidence_level: "verified",
  settled_by_customer: false,
  cost: { state: "pending", amount: null },
  ...more,
});

function report(org: "a" | "b"): MonthlyReport {
  return {
    month: "2026-12",
    generated_at: "2026-12-28T12:00:00Z",
    totals: {
      proposed: org === "a" ? 7 : 2,
      approved_by_person: 1,
      refused_by_person: 0,
      refused_by_policy: 0,
      succeeded: org === "a" ? 3 : 1,
      failed: 0,
      unknown: 0,
      in_progress: 0,
      succeeded_by_evidence:
        org === "a"
          ? { verified: 2, observed: 1, self_reported: 0 }
          : { verified: 0, observed: 0, self_reported: 1 },
    },
    cost:
      org === "a"
        ? [
            {
              currency: "EUR",
              metered_micros: "2500000",
              self_reported_micros: "0",
              measured_micros: "2500000",
              reconciled_micros: "0",
              pending_actions: 2,
            },
          ]
        : [],
    x402_payments: [],
    budget:
      org === "a"
        ? {
            budget_id: "00000000-0000-4000-8000-0000000000b1",
            currency: "EUR",
            period: { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" },
            limit_micros: "100000000",
            spent_micros: "2500000",
            held_micros: "0",
            available_micros: "97500000",
            blocked: false,
            blocked_reason: null,
          }
        : null,
    rows:
      org === "a"
        ? [row(1, "agent-a"), row(2, "agent-a", { evidence_level: "observed", outcome: "FAILED" })]
        : [row(3, "agent-b", { evidence_level: "self_reported" })],
    more: false,
  };
}
const DEC_8 = () => new Date("2026-12-08T23:30:00Z");
const shown = async (org: "a" | "b") => {
  render(<Report api={{ getReport: () => Promise.resolve(report(org)) }} now={DEC_8} />);
  await screen.findByTestId("report-summary");
};
const stat = (label: string) => screen.getByRole("group", { name: label });

describe("the monthly report on the design system", () => {
  it("org A: four summary cards, the cost with its pending actions, the budget available", async () => {
    await shown("a");
    expect(within(stat("Actions")).getByText("7")).toBeTruthy();
    expect(within(stat("Verified")).getByText("2 of 3")).toBeTruthy();
    expect(within(stat("Verified")).getByText("66 % of the successful actions")).toBeTruthy();
    expect(
      within(stat("Metered, not self-reported")).getByText("2.50 EUR + 2 pending"),
    ).toBeTruthy();
    expect(within(stat("Budget")).getByText("97.50 EUR available")).toBeTruthy();
    expect(screen.queryByText("agent-b")).toBeNull();
  });

  it("org B: no cost reads as none, and no budget card", async () => {
    await shown("b");
    expect(within(stat("Metered, not self-reported")).getByText("none")).toBeTruthy();
    expect(within(stat("Verified")).getByText("0 of 1")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Budget" })).toBeNull();
    expect(screen.queryByText("agent-a")).toBeNull();
  });

  it("each section is a card named by its heading", async () => {
    await shown("a");
    for (const name of [
      "Actions",
      "Cost",
      "Payments made by your agent (x402)",
      "Budget this month",
      "Each action",
    ])
      expect(screen.getByRole("region", { name }).classList.contains("lr-card")).toBe(true);
  });

  it("the actions stack on a phone; outcome and evidence are pills, only verified is green", async () => {
    await shown("a");
    const table = screen.getByRole("table", { name: "Each action" });
    expect(table.classList.contains("lr-table--stack")).toBe(true);
    const cells = (type: string) => {
      const tr = within(table).getByRole("link", { name: type }).closest("tr");
      if (tr === null) throw new Error(`no row for ${type}`);
      return within(tr).getAllByRole("cell");
    };
    const verified = cells("http.request.1");
    expect(verified[6]?.querySelector(".lr-badge")?.textContent).toBe("Succeeded");
    expect(verified[7]?.querySelector(".lr-badge--success")?.textContent).toBe("verified");
    const observed = cells("http.request.2");
    expect(observed[6]?.querySelector(".lr-badge--danger")?.textContent).toBe("Failed");
    expect(observed[7]?.querySelector(".lr-badge--info")?.textContent).toBe("observed");
  });

  it("on a phone the cost table names each value: every cell carries its column's name", async () => {
    await shown("a");
    const eur = screen.getByRole("rowheader", { name: "EUR" }).closest("tr");
    if (eur === null) throw new Error("no EUR row");
    expect([...eur.querySelectorAll("td")].map((td) => td.dataset["label"])).toEqual([
      "Checked against a provider's bill",
      "Metered, not yet checked",
      "of the metered: self-reported",
      "of the metered: not self-reported",
      "Actions with cost still pending",
    ]);
  });
});

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Report } from "../src/Report.js";
import type { MonthlyReport, ReportRow } from "../src/report.js";

/** C5 walk 5 #6: an outcome reads in words ("Succeeded"), never the raw state ("SUCCEEDED"). */
afterEach(cleanup);

const row = (n: number, outcome: ReportRow["outcome"]): ReportRow => ({
  action_id: `00000000-0000-4000-8000-00000000000${String(n)}`,
  created_at: "2026-12-03T10:00:00Z",
  type: `http.request.${String(n)}`,
  target: "api.example.com",
  agent_name: "agent",
  policy_decision: "ALLOW",
  approval: null,
  outcome,
  evidence_level: null,
  settled_by_customer: false,
  cost: { state: "not_applicable", amount: null },
});

const report: MonthlyReport = {
  month: "2026-12",
  generated_at: "2026-12-28T12:00:00Z",
  totals: {
    proposed: 3,
    approved_by_person: 0,
    refused_by_person: 0,
    refused_by_policy: 0,
    succeeded: 1,
    failed: 1,
    unknown: 1,
    in_progress: 0,
    succeeded_by_evidence: { verified: 0, observed: 0, self_reported: 0 },
  },
  cost: [],
  x402_payments: [],
  budget: null,
  rows: [row(1, "SUCCEEDED"), row(2, "UNKNOWN"), row(3, "FAILED")],
  more: false,
};

describe("the Outcome column reads in words", () => {
  it.each([
    ["http.request.1", "Succeeded"],
    ["http.request.2", "Outcome unknown"],
    ["http.request.3", "Failed"],
  ])("%s: %s", async (type, words) => {
    render(
      <Report
        api={{ getReport: () => Promise.resolve(report) }}
        now={() => new Date("2026-12-08T10:00:00Z")}
      />,
    );
    const tr = (await screen.findByRole("link", { name: type })).closest("tr");
    if (tr === null) throw new Error("no row");
    const badge = within(tr).getAllByRole("cell")[6]?.querySelector(".lr-badge");
    expect(badge?.textContent).toBe(words);
  });

  it("an unknown outcome is Unknown in the warning tone, never Failed (hard rule 5)", async () => {
    render(
      <Report
        api={{ getReport: () => Promise.resolve(report) }}
        now={() => new Date("2026-12-08T10:00:00Z")}
      />,
    );
    const tr = (await screen.findByRole("link", { name: "http.request.2" })).closest("tr");
    if (tr === null) throw new Error("no row");
    const cell = within(tr).getAllByRole("cell")[6];
    expect(cell?.querySelector(".lr-badge--warning")?.textContent).toBe("Outcome unknown");
    expect(cell?.textContent).not.toMatch(/fail/i);
  });
});

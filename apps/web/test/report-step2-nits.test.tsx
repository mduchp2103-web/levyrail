// Reports step 2, C12's nits on #1714. The policy column says what the policy decided in plain words,
// not its codes; and the Actions counts are a two-column list with the numbers right-aligned in
// tabular figures, at every width. Two tenants (rule 16): each org sees only its own rows.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Report } from "../src/Report.js";
import type { MonthlyReport, ReportRow } from "../src/report.js";

afterEach(cleanup);

const row = (n: number, agent: string, more: Partial<ReportRow>): ReportRow => ({
  action_id: `00000000-0000-4000-8000-00000000000${String(n)}`,
  created_at: "2026-12-03T10:00:00Z",
  type: `http.request.${String(n)}`,
  target: `site-${agent}.example.com`,
  agent_name: agent,
  policy_decision: "REQUIRE_APPROVAL",
  approval: null,
  outcome: "SUCCEEDED",
  evidence_level: "verified",
  settled_by_customer: false,
  cost: { state: "pending", amount: null },
  ...more,
});

const report = (rows: ReportRow[]): MonthlyReport => ({
  month: "2026-12",
  generated_at: "2026-12-28T12:00:00Z",
  totals: {
    proposed: rows.length,
    approved_by_person: 0,
    refused_by_person: 0,
    refused_by_policy: 0,
    succeeded: rows.length,
    failed: 0,
    unknown: 0,
    in_progress: 0,
    succeeded_by_evidence: { verified: rows.length, observed: 0, self_reported: 0 },
  },
  cost: [],
  x402_payments: [],
  budget: null,
  rows,
  more: false,
});

const ORG_A = [
  row(1, "agent-a", { policy_decision: "ALLOW" }),
  row(2, "agent-a", { policy_decision: "DENY" }),
  row(3, "agent-a", { policy_decision: "REQUIRE_APPROVAL", approval: "approved" }),
];
const ORG_B = [row(4, "agent-b", { policy_decision: "REQUIRE_APPROVAL" })];

const shown = async (rows: ReportRow[]) => {
  render(
    <Report
      api={{ getReport: () => Promise.resolve(report(rows)) }}
      now={() => new Date("2026-12-08T23:30:00Z")}
    />,
  );
  await screen.findByTestId("report-summary");
};
const policyCells = () =>
  [...document.querySelectorAll('td[data-label="Policy"]')].map((c) => c.textContent);

describe("Reports step 2: plain words and the counts list", () => {
  it("org A: the policy column says Allowed, Refused and Asked a person, never the codes", async () => {
    await shown(ORG_A);
    expect(policyCells()).toEqual(["Allowed", "Refused", "Asked a person"]);
    expect(screen.queryByText("REQUIRE_APPROVAL")).toBeNull();
    expect(screen.queryByText("agent-b")).toBeNull();
  });

  it("org B: its own row only, in plain words", async () => {
    await shown(ORG_B);
    expect(policyCells()).toEqual(["Asked a person"]);
    expect(screen.queryByText("agent-a")).toBeNull();
  });

  it("the counts list keeps two columns with right-aligned tabular numbers, on a phone too", () => {
    const css = readFileSync(join(import.meta.dirname, "..", "src", "report.css"), "utf8").replace(
      /\/\*[^]*?\*\//g,
      "",
    );
    expect(css).toMatch(
      /\.report-counts\.report-counts \{[^}]*grid-template-columns: minmax\(0, 1fr\) auto;/,
    );
    expect(css).toMatch(
      /\.report-counts\.report-counts dd \{[^}]*text-align: right;[^}]*font-variant-numeric: tabular-nums;/,
    );
    // No phone rule takes the list back to one column.
    expect(css).not.toMatch(/\.report-counts[^{]*\{[^}]*grid-template-columns: minmax\(0, 1fr\);/);
  });
});

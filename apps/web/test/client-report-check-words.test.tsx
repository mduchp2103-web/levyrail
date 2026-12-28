import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ReportBranding } from "../src/branding.js";
import { ClientReport } from "../src/ClientReport.js";
import type { MonthlyReport, ReportRow } from "../src/report.js";

/**
 * C9 (ops #5 8114418595 §2, 8133821097): the client's report says a success whose independent
 * check failed in the mail's words, without our name: the page carries the agency's. The row:
 * "but the check did not find what was declared"; the tile's note: "successes where the check did
 * not find what was declared". Two orgs, each with its own figures.
 */
afterEach(cleanup);

const row = (n: number, more: Partial<ReportRow>): ReportRow => ({
  action_id: `00000000-0000-4000-8000-00000000000${String(n)}`,
  created_at: "2026-12-03T10:00:00Z",
  type: `type.n${String(n)}`,
  target: "site.example",
  agent_name: "agent",
  policy_decision: "REQUIRE_APPROVAL",
  approval: "approved",
  outcome: "SUCCEEDED",
  evidence_level: "observed",
  verification: "NOT_CHECKED",
  settled_by_customer: false,
  cost: { state: "not_applicable", amount: null },
  ...more,
});

function report(org: "a" | "b"): MonthlyReport {
  const a = org === "a";
  return {
    month: "2026-12",
    generated_at: "2026-12-08T09:00:00Z",
    totals: {
      proposed: 2,
      approved_by_person: 2,
      refused_by_person: 0,
      refused_by_policy: 0,
      succeeded: 2,
      failed: 0,
      unknown: 0,
      in_progress: 0,
      succeeded_by_evidence: { verified: 1, observed: 1, self_reported: 0 },
      invalidated: 0,
      expired: 0,
      verification_failed: a ? 1 : 3,
    },
    cost: [],
    x402_payments: [],
    budget: null,
    rows: a
      ? [row(1, { verification: "FAILED" }), row(2, { verification: "VERIFIED" })]
      : [row(3, { verification: "FAILED" }), row(4, { verification: "VERIFIED" })],
    more: false,
  };
}

const brand = (org: "a" | "b"): ReportBranding => ({
  display_name: org === "a" ? "Agency A" : "Agency B",
  logo_url: null,
  accent_color: null,
  footer_text: null,
  updated_at: "2026-12-01T09:00:00Z",
});

const ROW = "but the check did not find what was declared";
const NOTE = "successes where the check did not find what was declared";

describe("the client's report: a failed check, in the mail's words", () => {
  it.each([
    ["a", "type.n1", "type.n2", "1"],
    ["b", "type.n3", "type.n4", "3"],
  ] as const)(
    "org %s: beside the success and under the tile; never our name",
    async (org, failed, ok, n) => {
      render(
        <ClientReport
          api={{
            getReport: () => Promise.resolve(report(org)),
            getReportBranding: () => Promise.resolve(brand(org)),
            setReportBranding: () => Promise.reject(new Error("not on this page")),
          }}
          now={() => new Date("2026-12-08T10:00:00Z")}
        />,
      );
      const tr = (await screen.findByText(failed)).closest("tr");
      expect(tr?.textContent).toContain(ROW);
      expect(screen.getByText(ok).closest("tr")?.textContent).not.toContain(ROW);
      const tile = within(screen.getByTestId("client-summary"))
        .getByText("Read did not match")
        .closest(".client-tile");
      expect(tile?.textContent).toContain(n);
      expect(tile?.textContent).toContain(NOTE);
      expect(document.body.textContent).not.toContain("independent read did not match");
      expect(document.body.textContent).not.toContain("Levyrail's check");
    },
  );
});

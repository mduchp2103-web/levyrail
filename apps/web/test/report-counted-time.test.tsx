import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Report } from "../src/Report.js";
import type { MonthlyReport, ReportApi, ReportRow } from "../src/report.js";

/**
 * The report's "counted at" for people (first-run walk): "28 Dec 2026, 12:00 UTC", with the
 * exact instant in `title`. The report body is the one of `report.test.tsx`.
 */
afterEach(cleanup);

const row = (n: number, agent: string, cost: ReportRow["cost"], more: Partial<ReportRow> = {}) =>
  ({
    action_id: `00000000-0000-4000-8000-00000000000${String(n)}`,
    created_at: "2026-12-03T10:00:00Z",
    type: "http.request",
    target: "api.example.com",
    agent_name: agent,
    policy_decision: "REQUIRE_APPROVAL",
    approval: "approved",
    outcome: "SUCCEEDED",
    evidence_level: "self_reported",
    settled_by_customer: false,
    cost,
    ...more,
  }) satisfies ReportRow;

function report(month: string, org: "a" | "b"): MonthlyReport {
  return {
    month,
    generated_at: `${month}-28T12:00:00Z`,
    totals: {
      proposed: org === "a" ? 7 : 1,
      approved_by_person: 3,
      refused_by_person: 1,
      refused_by_policy: 2,
      succeeded: 4,
      failed: 1,
      unknown: 1,
      in_progress: 1,
      succeeded_by_evidence: { verified: 2, observed: 1, self_reported: 1 },
    },
    cost:
      org === "a"
        ? [
            {
              currency: "EUR",
              metered_micros: "2500001",
              self_reported_micros: "1",
              measured_micros: "2500000",
              reconciled_micros: "1000000",
              pending_actions: 2,
            },
          ]
        : [],
    x402_payments:
      org === "a"
        ? [
            {
              network: "eip155:8453",
              asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
              amount: "123456789012345678901234567890",
              payments: 3,
            },
          ]
        : [],
    budget:
      month === "2026-12" && org === "a"
        ? {
            budget_id: "00000000-0000-4000-8000-0000000000b1",
            currency: "EUR",
            period: { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" },
            limit_micros: "100000000",
            spent_micros: "2500001",
            held_micros: "500000",
            available_micros: "96999999",
            blocked: false,
            blocked_reason: null,
          }
        : null,
    rows:
      org === "a"
        ? [
            row(1, "agent-a", { state: "pending", amount: null }),
            row(2, "agent-a", { state: "not_applicable", amount: null }, { outcome: null }),
            row(3, "agent-a", {
              state: "metered",
              amount: { amount_micros: "1500000", currency: "EUR", self_reported_micros: "1" },
            }),
            row(4, "agent-a", {
              state: "reconciled",
              amount: { amount_micros: "1000000", currency: "EUR", self_reported_micros: "0" },
            }),
          ]
        : [row(5, "agent-b", { state: "pending", amount: null })],
    more: false,
  };
}

describe("monthly report: when it was counted", () => {
  it("reads as a time for people and keeps the exact instant in title", async () => {
    const api: ReportApi = { getReport: () => Promise.resolve(report("2026-12", "a")) };
    render(<Report api={api} now={() => new Date("2026-12-08T23:30:00Z")} />);
    const line = await screen.findByText("2026-12, counted at 28 Dec 2026, 12:00 UTC.");
    expect(line.title).toBe("2026-12-28T12:00:00Z");
  });
});

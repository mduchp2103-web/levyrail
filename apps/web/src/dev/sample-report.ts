/**
 * A sample month for local development (`VITE_LEVYRAIL_FAKE_API=1`), so `/report` and
 * `/report/client` can be previewed. Not product data: the agents, hosts and amounts are made up,
 * and the figures are fixed, not counted from the fake's actions. Any month gets the same rows,
 * dated in that month; there is no budget body.
 */
import { ApiProblem } from "../api.js";
import type { MonthlyReport, ReportRow } from "../report.js";

const MONTH = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

const row = (n: number, more: Partial<ReportRow>): ReportRow => ({
  action_id: `00000000-0000-4000-8000-0000000003${String(n).padStart(2, "0")}`,
  created_at: "",
  type: "wordpress.post.publish",
  target: "blog.example.test",
  agent_name: "content-agent",
  policy_decision: "REQUIRE_APPROVAL",
  approval: "approved",
  outcome: "SUCCEEDED",
  evidence_level: "verified",
  settled_by_customer: false,
  cost: {
    state: "reconciled",
    amount: { amount_micros: "420000", currency: "EUR", self_reported_micros: "0" },
  },
  ...more,
});

export function sampleReport(month: string, now: Date): MonthlyReport {
  if (!MONTH.test(month))
    throw new ApiProblem({ status: 400, code: "validation_failed", detail: "month is YYYY-MM" });
  const at = (day: string, time: string) => `${month}-${day}T${time}Z`;
  return {
    month,
    generated_at: now.toISOString().replace(/\.[0-9]+Z$/, "Z"),
    totals: {
      proposed: 6,
      approved_by_person: 4,
      refused_by_person: 1,
      refused_by_policy: 1,
      succeeded: 3,
      failed: 0,
      unknown: 1,
      in_progress: 0,
      succeeded_by_evidence: { verified: 1, observed: 1, self_reported: 1 },
    },
    cost: [
      {
        currency: "EUR",
        metered_micros: "1250000",
        self_reported_micros: "250000",
        measured_micros: "1000000",
        reconciled_micros: "420000",
        pending_actions: 1,
      },
    ],
    x402_payments: [],
    budget: null,
    // Newest first, as the API answers (api-spec §4.12).
    rows: [
      row(1, { created_at: at("02", "09:14:00") }),
      row(2, {
        created_at: at("03", "11:02:00"),
        type: "wordpress.page.update",
        evidence_level: "observed",
        cost: {
          state: "metered",
          amount: { amount_micros: "1000000", currency: "EUR", self_reported_micros: "0" },
        },
      }),
      row(3, {
        created_at: at("05", "16:40:00"),
        type: "http.request",
        target: "api.crm.example.test",
        agent_name: "crm-agent",
        evidence_level: "self_reported",
        settled_by_customer: true,
        cost: {
          state: "metered",
          amount: { amount_micros: "250000", currency: "EUR", self_reported_micros: "250000" },
        },
      }),
      row(4, {
        created_at: at("07", "08:05:00"),
        outcome: "UNKNOWN",
        evidence_level: null,
        cost: { state: "pending", amount: null },
      }),
      row(5, {
        created_at: at("08", "13:30:00"),
        approval: "refused",
        outcome: null,
        evidence_level: null,
        cost: { state: "not_applicable", amount: null },
      }),
      row(6, {
        created_at: at("09", "10:00:00"),
        type: "payment.send",
        policy_decision: "DENY",
        approval: null,
        outcome: null,
        evidence_level: null,
        cost: { state: "not_applicable", amount: null },
      }),
    ].reverse(),
    more: false,
  };
}

/**
 * The second sample workspace's month: smaller, in USD, a different agent and site, one action
 * still running. Nothing in it appears in the first workspace's month, so a screen that showed the
 * wrong workspace's report would be visible at a glance.
 */
export function sampleReportB(month: string, now: Date): MonthlyReport {
  if (!MONTH.test(month))
    throw new ApiProblem({ status: 400, code: "validation_failed", detail: "month is YYYY-MM" });
  const at = (day: string, time: string) => `${month}-${day}T${time}Z`;
  const b = (n: number, more: Partial<ReportRow>): ReportRow =>
    row(n, {
      action_id: `00000000-0000-4000-8000-0000000004${String(n).padStart(2, "0")}`,
      type: "cms.create_draft",
      target: "news.second.example.test",
      agent_name: "newsletter-agent",
      policy_decision: "ALLOW",
      approval: null,
      ...more,
    });
  return {
    month,
    generated_at: now.toISOString().replace(/\.[0-9]+Z$/, "Z"),
    totals: {
      proposed: 2,
      approved_by_person: 0,
      refused_by_person: 0,
      refused_by_policy: 0,
      succeeded: 1,
      failed: 0,
      unknown: 0,
      in_progress: 1,
      succeeded_by_evidence: { verified: 1, observed: 0, self_reported: 0 },
    },
    cost: [
      {
        currency: "USD",
        // A reconciled action counts only in reconciled_micros, as the API sums it.
        metered_micros: "0",
        self_reported_micros: "0",
        measured_micros: "0",
        reconciled_micros: "80000",
        pending_actions: 1,
      },
    ],
    x402_payments: [],
    budget: null,
    rows: [
      b(1, {
        created_at: at("04", "07:30:00"),
        cost: {
          state: "reconciled",
          amount: { amount_micros: "80000", currency: "USD", self_reported_micros: "0" },
        },
      }),
      b(2, {
        created_at: at("06", "15:45:00"),
        outcome: null,
        evidence_level: null,
        cost: { state: "pending", amount: null },
      }),
    ].reverse(),
    more: false,
  };
}

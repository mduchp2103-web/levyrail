// The report and the policy preview (docs/api-spec-v1.md §4.12, §4.5a; issue #810). Every negative
// case changes one part of a valid example.
import { describe, expect, it } from "vitest";
import {
  MonthlyReport,
  PolicyPreviewRequest,
  PolicyPreviewResponse,
  ReportQuery,
} from "../../packages/contracts/src/api/index.js";

const ID = "01900000-0000-7000-8000-000000000000";
const T = "2026-12-10T10:00:00.000Z";
const without = (o: object, field: string): object =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));
const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown): boolean =>
  schema.safeParse(v).success;

const row = {
  action_id: ID,
  created_at: T,
  type: "http.request",
  target: "example.com",
  agent_name: "seo-bot",
  policy_decision: "REQUIRE_APPROVAL",
  approval: "approved",
  outcome: "SUCCEEDED",
  evidence_level: "verified",
  settled_by_customer: false,
  cost: {
    state: "metered",
    amount: { amount_micros: "250000", currency: "USD", self_reported_micros: "250000" },
  },
};
const report = {
  month: "2026-12",
  generated_at: T,
  totals: {
    proposed: 3,
    approved_by_person: 1,
    refused_by_person: 1,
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
      metered_micros: "250000",
      self_reported_micros: "250000",
      measured_micros: "0",
      reconciled_micros: "0",
      pending_actions: 1,
    },
  ],
  budget: null,
  x402_payments: [],
  rows: [row],
  more: false,
};

describe("ReportQuery", () => {
  it("is a month and nothing else", () => {
    expect(ok(ReportQuery, { month: "2026-12" })).toBe(true);
    for (const month of ["2026-13", "2026-00", "2026-1", "202612", "2026-12-01", "", 202612])
      expect(ok(ReportQuery, { month }), String(month)).toBe(false);
    expect(ok(ReportQuery, { month: "2026-12", org_id: ID })).toBe(false);
    expect(ok(ReportQuery, {})).toBe(false);
  });
});

describe("MonthlyReport", () => {
  it("accepts a report", () => {
    expect(ok(MonthlyReport, report)).toBe(true);
  });
  it("keeps money as integer strings and counts as integers", () => {
    const cost = (c: object) => ({ ...report, cost: [{ ...report.cost[0], ...c }] });
    for (const bad of [
      { metered_micros: 250000 },
      { metered_micros: "2.5" },
      { reconciled_micros: "-1" },
      { pending_actions: -1 },
      { pending_actions: 1.5 },
    ])
      expect(ok(MonthlyReport, cost(bad)), JSON.stringify(bad)).toBe(false);
    expect(ok(MonthlyReport, { ...report, totals: { ...report.totals, proposed: "3" } })).toBe(
      false,
    );
  });
  it("a pending cost has no amount, and a figure has one (never a pending 0)", () => {
    const withCost = (cost: { state: string; amount: object | null }) => ({
      ...report,
      rows: [
        {
          ...row,
          cost: {
            ...cost,
            amount: cost.amount === null ? null : { self_reported_micros: "0", ...cost.amount },
          },
        },
      ],
    });
    expect(ok(MonthlyReport, withCost({ state: "pending", amount: null }))).toBe(true);
    expect(ok(MonthlyReport, withCost({ state: "not_applicable", amount: null }))).toBe(true);
    expect(
      ok(
        MonthlyReport,
        withCost({ state: "reconciled", amount: { amount_micros: "0", currency: "USD" } }),
      ),
    ).toBe(true);
    expect(
      ok(
        MonthlyReport,
        withCost({ state: "pending", amount: { amount_micros: "0", currency: "USD" } }),
      ),
    ).toBe(false);
    expect(ok(MonthlyReport, withCost({ state: "metered", amount: null }))).toBe(false);
    expect(ok(MonthlyReport, withCost({ state: "free", amount: null }))).toBe(false);
  });
  it("a row carries no note, no payload and nothing outside its fields", () => {
    for (const extra of [{ note: "x" }, { payload: {} }, { reason: "x" }, { org_id: ID }])
      expect(ok(MonthlyReport, { ...report, rows: [{ ...row, ...extra }] })).toBe(false);
    expect(ok(MonthlyReport, { ...report, rows: [without(row, "settled_by_customer")] })).toBe(
      false,
    );
  });
  it("the current month carries the budget as GET /v1/budget gives it", () => {
    const budget = {
      budget_id: ID,
      currency: "USD",
      period: { start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z" },
      limit_micros: "1000000",
      spent_micros: "250000",
      held_micros: "0",
      available_micros: "750000",
      blocked: false,
      blocked_reason: null,
    };
    expect(ok(MonthlyReport, { ...report, budget })).toBe(true);
    expect(ok(MonthlyReport, { ...report, budget: { ...budget, spent_micros: 250000 } })).toBe(
      false,
    );
  });
  it("holds at most 500 rows and says whether there are more", () => {
    expect(ok(MonthlyReport, { ...report, rows: Array(500).fill(row), more: true })).toBe(true);
    expect(ok(MonthlyReport, { ...report, rows: Array(501).fill(row), more: true })).toBe(false);
    expect(ok(MonthlyReport, without(report, "more"))).toBe(false);
  });
});

const doc = { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] };
describe("PolicyPreviewRequest", () => {
  it("is a draft and a period of 7 or 30 days", () => {
    expect(ok(PolicyPreviewRequest, { document: doc, period_days: 7 })).toBe(true);
    expect(ok(PolicyPreviewRequest, { document: doc, period_days: 30 })).toBe(true);
    for (const period_days of [0, 1, 14, 31, "7", null])
      expect(ok(PolicyPreviewRequest, { document: doc, period_days }), String(period_days)).toBe(
        false,
      );
    expect(ok(PolicyPreviewRequest, { document: doc })).toBe(false);
    expect(ok(PolicyPreviewRequest, { document: doc, period_days: 7, org_id: ID })).toBe(false);
  });
  it("checks the draft as a publish does (a default of ALLOW is refused)", () => {
    expect(
      ok(PolicyPreviewRequest, { document: { ...doc, default: "ALLOW" }, period_days: 7 }),
    ).toBe(false);
  });
});

describe("PolicyPreviewResponse", () => {
  const prow = {
    action_id: ID,
    type: "http.request",
    created_at: T,
    sandbox: false,
    decision_then: "ALLOW",
    decision_draft: "REQUIRE_APPROVAL",
    matched_rule_ids: ["big-spend"],
  };
  const response = {
    data: [prow],
    totals: [{ then: "ALLOW", draft: "REQUIRE_APPROVAL", count: 1 }],
    require_approval_net: 1,
    more: false,
  };
  it("accepts a comparison, an unreadable draft decision, and a negative net", () => {
    expect(ok(PolicyPreviewResponse, response)).toBe(true);
    expect(
      ok(PolicyPreviewResponse, { ...response, data: [{ ...prow, decision_draft: "unreadable" }] }),
    ).toBe(true);
    expect(ok(PolicyPreviewResponse, { ...response, require_approval_net: -3 })).toBe(true);
  });
  it("refuses an unreadable decision 'then', a zero count and anything outside the fields", () => {
    expect(
      ok(PolicyPreviewResponse, { ...response, data: [{ ...prow, decision_then: "unreadable" }] }),
    ).toBe(false);
    expect(
      ok(PolicyPreviewResponse, {
        ...response,
        totals: [{ then: "ALLOW", draft: "DENY", count: 0 }],
      }),
    ).toBe(false);
    for (const extra of [{ payload: {} }, { snapshot: {} }, { org_id: ID }])
      expect(ok(PolicyPreviewResponse, { ...response, data: [{ ...prow, ...extra }] })).toBe(false);
    expect(ok(PolicyPreviewResponse, { ...response, require_approval_net: 1.5 })).toBe(false);
    expect(ok(PolicyPreviewResponse, { ...response, data: Array(501).fill(prow) })).toBe(false);
  });
});

// The monthly report says where a cost comes from (docs/api-spec-v1.md §4.12;
// docs/debut/f3-whitelabel-report-spec.md §2.3; founder 7/12, #278 7485017170 item 6): the
// metered figure splits into self-reported and measured, and x402 payments are listed apart in
// atomic units. Every negative case changes one part of a valid example.
import { describe, expect, it } from "vitest";
import { MonthlyReport } from "../../packages/contracts/src/api/index.js";

const T = "2026-12-10T10:00:00.000Z";
const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const ok = (v: unknown): boolean => MonthlyReport.safeParse(v).success;
const without = (o: object, field: string): object =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));

const row = {
  action_id: "01900000-0000-7000-8000-000000000000",
  created_at: T,
  type: "http.request",
  target: "example.com",
  agent_name: "seo-bot",
  policy_decision: "ALLOW",
  approval: null,
  outcome: "SUCCEEDED",
  evidence_level: "self_reported",
  settled_by_customer: false,
  cost: {
    state: "metered",
    amount: { amount_micros: "8634", currency: "USD", self_reported_micros: "300" },
  },
};
const line = {
  currency: "USD",
  metered_micros: "8634",
  self_reported_micros: "300",
  measured_micros: "8334",
  reconciled_micros: "8400",
  pending_actions: 0,
};
const payment = { network: BASE, asset: USDC, amount: "40", payments: 1 };
const report = {
  month: "2026-12",
  generated_at: T,
  totals: {
    proposed: 1,
    approved_by_person: 0,
    refused_by_person: 0,
    refused_by_policy: 0,
    succeeded: 1,
    failed: 0,
    unknown: 0,
    in_progress: 0,
    succeeded_by_evidence: { verified: 0, observed: 0, self_reported: 1 },
  },
  cost: [line],
  budget: null,
  x402_payments: [payment],
  rows: [row],
  more: false,
};
const withLine = (o: object) => ({ ...report, cost: [{ ...line, ...o }] });
const withRowAmount = (o: object) => ({
  ...report,
  rows: [{ ...row, cost: { ...row.cost, amount: { ...row.cost.amount, ...o } } }],
});
const withPayment = (o: object) => ({ ...report, x402_payments: [{ ...payment, ...o }] });

describe("MonthlyReport: where a cost comes from", () => {
  it("accepts a report with both parts of the metered figure and x402 payments", () => {
    expect(ok(report)).toBe(true);
    expect(ok({ ...report, x402_payments: [] })).toBe(true);
  });
  it("needs both parts of the metered figure, as integer strings", () => {
    for (const field of ["self_reported_micros", "measured_micros"]) {
      expect(ok({ ...report, cost: [without(line, field)] })).toBe(false);
      expect(ok(withLine({ [field]: 300 }))).toBe(false);
      expect(ok(withLine({ [field]: "-1" }))).toBe(false);
      expect(ok(withLine({ [field]: "1.5" }))).toBe(false);
    }
  });
  it("a row's figure carries its self-reported part, an integer string", () => {
    expect(ok(withRowAmount({ self_reported_micros: "0" }))).toBe(true);
    expect(ok(withRowAmount({ self_reported_micros: null }))).toBe(false);
    expect(ok(withRowAmount({ self_reported_micros: 300 }))).toBe(false);
    expect(ok(withRowAmount({ self_reported_micros: "-1" }))).toBe(false);
    const noPart = without(row.cost.amount, "self_reported_micros");
    expect(ok({ ...report, rows: [{ ...row, cost: { ...row.cost, amount: noPart } }] })).toBe(
      false,
    );
    const pending = { state: "pending", amount: null };
    expect(ok({ ...report, rows: [{ ...row, cost: pending }] })).toBe(true);
  });
  it("an x402 amount is an atomic integer string that may pass 2^256 when summed", () => {
    expect(ok(withPayment({ amount: "9".repeat(79) }))).toBe(true);
    expect(ok(withPayment({ amount: "0" }))).toBe(true);
    for (const amount of [40, "040", "-1", "1.5", "1e3", "9".repeat(91)])
      expect(ok(withPayment({ amount }))).toBe(false);
  });
  it("an x402 line is one network and one lower-case asset with at least one payment", () => {
    expect(ok(withPayment({ payments: 0 }))).toBe(false);
    expect(ok(withPayment({ payments: 1.5 }))).toBe(false);
    expect(ok(withPayment({ asset: USDC.toUpperCase().replace("0X", "0x") }))).toBe(false);
    expect(ok(withPayment({ network: "base" }))).toBe(false);
    expect(ok(withPayment({ currency: "USD" }))).toBe(false);
    expect(ok(without(report, "x402_payments"))).toBe(false);
  });
});

// The report's approval and verification states (ADR-027 §7, A2; findings F8-1 and F8-2;
// docs/api-spec-v1.md §4.12, `planned`): `approval` may say an authorization ended INVALIDATED or
// EXPIRED, each row may carry its verification state, and three totals count them. The new keys
// are optional until the count fills them (§7.3): absent, never `null` in their place.
import { describe, expect, it } from "vitest";
import { ReportQuery, ReportRow, ReportTotals } from "../../packages/contracts/src/api/index.js";

const row = {
  action_id: "01900000-0000-7000-8000-000000000000",
  created_at: "2026-12-10T10:00:00.000Z",
  type: "http.request",
  target: "api.example.com",
  agent_name: "order-bot",
  policy_decision: "REQUIRE_APPROVAL",
  approval: "approved",
  outcome: "SUCCEEDED",
  evidence_level: "observed",
  settled_by_customer: false,
  cost: { state: "not_applicable", amount: null },
};
const totals = {
  proposed: 3,
  approved_by_person: 1,
  refused_by_person: 0,
  refused_by_policy: 0,
  succeeded: 1,
  failed: 0,
  unknown: 0,
  in_progress: 0,
  succeeded_by_evidence: { verified: 0, observed: 1, self_reported: 0 },
};
const okRow = (v: unknown): boolean => ReportRow.safeParse(v).success;
const okTotals = (v: unknown): boolean => ReportTotals.safeParse(v).success;

describe("GET /v1/report: approval and verification states (ADR-027 §7)", () => {
  it("approval may say an authorization was invalidated or expired (F8-2)", () => {
    expect(okRow({ ...row, approval: "invalidated", outcome: null })).toBe(true);
    expect(okRow({ ...row, approval: "expired", outcome: null })).toBe(true);
    for (const a of ["approved", "refused", "waiting", null])
      expect(okRow({ ...row, approval: a })).toBe(true);
    for (const a of ["INVALIDATED", "cancelled", "", 1])
      expect(okRow({ ...row, approval: a })).toBe(false);
  });

  it("a row carries its verification state, a failed read apart from the outcome (F8-1)", () => {
    expect(okRow(row)).toBe(true);
    for (const v of ["VERIFIED", "FAILED", "UNKNOWN", "NOT_CHECKED"])
      expect(okRow({ ...row, verification: v })).toBe(true);
    for (const v of [null, "verified", "UNVERIFIABLE", ""])
      expect(okRow({ ...row, verification: v })).toBe(false);
  });

  it("the totals count invalidated, expired and failed reads, each optional, never null", () => {
    expect(okTotals(totals)).toBe(true);
    expect(okTotals({ ...totals, invalidated: 1, expired: 0, verification_failed: 1 })).toBe(true);
    for (const k of ["invalidated", "expired", "verification_failed"]) {
      expect(okTotals({ ...totals, [k]: null })).toBe(false);
      expect(okTotals({ ...totals, [k]: -1 })).toBe(false);
      expect(okTotals({ ...totals, [k]: 1.5 })).toBe(false);
    }
  });

  it("is in the OpenAPI document, the new keys optional", async () => {
    type Obj = { properties: Record<string, unknown>; required?: string[] };
    const doc = (await import("../../apps/api/openapi.json", { with: { type: "json" } }))
      .default as unknown as {
      components: {
        schemas: Record<string, { properties: { rows: { items: Obj }; totals: Obj } }>;
      };
    };
    const report = doc.components.schemas.MonthlyReport;
    expect(report).toBeDefined();
    const items = report?.properties.rows.items;
    const t = report?.properties.totals;
    for (const v of ["invalidated", "expired"])
      expect(JSON.stringify(items?.properties.approval)).toContain(`"${v}"`);
    expect(JSON.stringify(items?.properties.verification)).toContain('"NOT_CHECKED"');
    expect(items?.required ?? []).not.toContain("verification");
    expect(t?.required ?? []).not.toContain("verification_failed");
    expect(Object.keys(t?.properties ?? {})).toEqual(
      expect.arrayContaining(["invalidated", "expired", "verification_failed"]),
    );
  });
});

describe("GET /v1/report and its export: a month the database can read (C14, 8094193291)", () => {
  const ok = (month: string): boolean => ReportQuery.safeParse({ month }).success;
  it("refuses the year 0000 and 9999-12, which are a 500 in the database", () => {
    expect(ok("0000-01")).toBe(false);
    expect(ok("0000-12")).toBe(false);
    expect(ok("9999-12")).toBe(false);
  });
  it("keeps every other month, at both ends", () => {
    for (const m of ["0001-01", "0050-01", "2026-12", "9999-11", "9998-12"])
      expect(ok(m)).toBe(true);
    for (const m of ["2026-13", "2026-00", "26-12", "2026-1"]) expect(ok(m)).toBe(false);
  });
});

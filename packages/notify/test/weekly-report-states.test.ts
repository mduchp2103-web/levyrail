// ADR-027 §7 (A2; findings F8-1 and F8-2), §7.2 item 5: the weekly e-mail says when Levyrail's own read
// did not match (a part of "Ended SUCCEEDED", on the line right under it) and counts the approvals that did
// not hold apart from "Approved by a person". A figure of zero adds no line; an inconsistent figure is
// refused, never written.
import { describe, expect, it } from "vitest";
import {
  type WeeklyReportInput,
  type WeeklyReportTotals,
  buildWeeklyReportEmail,
} from "../src/index.js";

const totals: WeeklyReportTotals = {
  proposed: 12,
  approvedByPerson: 5,
  refusedByPerson: 1,
  refusedByPolicy: 2,
  succeeded: 8,
  failed: 1,
  unknown: 1,
  inProgress: 0,
  succeededByEvidence: { verified: 5, observed: 2, selfReported: 1 },
  invalidated: 0,
  expired: 0,
  verificationFailed: 0,
};
const input = (over: Partial<WeeklyReportTotals> = {}): WeeklyReportInput => ({
  orgName: "Acme Client",
  weekStart: "2026-12-07",
  totals: { ...totals, ...over },
  cost: [],
  x402Payments: 0,
  dashboardOrigin: "https://app.example.test",
});
const lines = (over: Partial<WeeklyReportTotals> = {}) =>
  buildWeeklyReportEmail(input(over)).text.split("\n");

describe("the weekly e-mail: approval and verification states (ADR-027 §7.2 item 5)", () => {
  it("a read that did not match is a line right under Ended SUCCEEDED, a part of it", () => {
    const l = lines({ verificationFailed: 2 });
    const at = l.findIndex((x) => x.startsWith("  Ended SUCCEEDED: 8"));
    expect(at).toBeGreaterThan(-1);
    expect(l[at + 1]).toBe("    Of these, Levyrail's check did not find what was declared: 2");
    expect(l[at + 2]).toBe("  Ended FAILED: 1");
  });

  it("the approvals that did not hold are counted apart, not in Approved by a person", () => {
    const l = lines({ invalidated: 2, expired: 1 });
    expect(l).toContain("  Approved by a person: 5");
    expect(l).toContain("  Did not run, because it changed: 2");
    expect(l).toContain("  Did not run in time: 1");
  });

  it("a zero adds no line, so a quiet week reads as before", () => {
    const text = buildWeeklyReportEmail(input()).text;
    expect(text).not.toContain("did not find what was declared");
    expect(text).not.toContain("Did not run, because it changed");
    expect(text).not.toContain("Did not run in time");
  });

  it("a week with no action keeps its one sentence and none of the new lines", () => {
    const text = buildWeeklyReportEmail(
      input({
        proposed: 0,
        approvedByPerson: 0,
        refusedByPerson: 0,
        refusedByPolicy: 0,
        succeeded: 0,
        failed: 0,
        unknown: 0,
        succeededByEvidence: { verified: 0, observed: 0, selfReported: 0 },
      }),
    ).text;
    expect(text).toContain("No actions this week.");
    expect(text).not.toContain("did not find what was declared");
  });

  it("the limits are legitimate: every success read wrongly, every proposal not held", () => {
    expect(() => buildWeeklyReportEmail(input({ verificationFailed: 8 }))).not.toThrow();
    expect(() => buildWeeklyReportEmail(input({ invalidated: 7, expired: 5 }))).not.toThrow();
  });

  it("a week whose only number is a new one cannot say it had no action", () => {
    const none = {
      proposed: 0,
      approvedByPerson: 0,
      refusedByPerson: 0,
      refusedByPolicy: 0,
      succeeded: 0,
      failed: 0,
      unknown: 0,
      succeededByEvidence: { verified: 0, observed: 0, selfReported: 0 },
    };
    for (const k of ["invalidated", "expired", "verificationFailed"] as const)
      expect(() => buildWeeklyReportEmail(input({ ...none, [k]: 1 }))).toThrow(RangeError);
  });

  it("a figure above its whole, or not a count, is refused and never written", () => {
    expect(() => buildWeeklyReportEmail(input({ verificationFailed: 9 }))).toThrow(RangeError);
    expect(() => buildWeeklyReportEmail(input({ invalidated: 10, expired: 3 }))).toThrow(
      RangeError,
    );
    for (const k of ["invalidated", "expired", "verificationFailed"] as const)
      for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
        expect(() => buildWeeklyReportEmail(input({ [k]: bad }))).toThrow(RangeError);
  });

  it("holds no row text, no host and none of the words audited or compliant", () => {
    const text = buildWeeklyReportEmail(
      input({ verificationFailed: 1, invalidated: 1, expired: 1 }),
    ).text;
    expect(text).not.toMatch(/audited|compliant/i);
    expect(text.match(/https?:\/\/[^\s)]+/g)).toEqual(["https://app.example.test/report"]);
  });
});

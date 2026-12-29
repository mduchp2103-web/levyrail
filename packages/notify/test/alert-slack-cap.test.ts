import { describe, expect, it } from "vitest";
import { buildMismatchAlert, renderAlertSlack, renderAlertTelegram } from "../src/index.js";

// Audit finding R3-4: Slack refuses a section over 3000 characters, so an alert whose section is
// longer is never posted. The alert degrades, never drops (LEV-021 §4): an action type longer than
// any the contract allows (`ActionTypeName`, at most 32 + 1 + 64) shows as "(unknown type)".
const SLACK_SECTION_MAX = 3000;
const input = (actionType: string) => ({
  actionType,
  claimedBy: "dispatch" as const,
  failedChecks: Array.from({ length: 9 }, (_, i) => `check_${String(i)}_${"x".repeat(52)}`),
  recordedAt: "2026-12-10T10:04:05.000Z",
  receiptUrl: "https://app.levyrail.com/actions/01900000-0000-7000-8000-0000000000aa",
});
const section = (actionType: string): string =>
  JSON.stringify(renderAlertSlack(buildMismatchAlert(input(actionType))).blocks[0]?.text?.text);

describe("the Slack alert section stays within Slack's limit (R3-4)", () => {
  it("a type of the longest form the regex admits still fits", () => {
    const long = ["a".repeat(800), "b".repeat(800), "c".repeat(800), "d".repeat(800)].join(".");
    expect(section(long).length).toBeLessThanOrEqual(SLACK_SECTION_MAX);
    expect(section(long)).toContain("(unknown type)");
  });
  it("the longest type the contract allows is still shown", () => {
    const max = `${"a".repeat(32)}.${"b".repeat(64)}`;
    expect(section(max)).toContain(max);
    expect(section(max).length).toBeLessThanOrEqual(SLACK_SECTION_MAX);
  });
  it("128 characters are shown and 129 are not", () => {
    const at = (n: number) => `a.${"b".repeat(n - 2)}`;
    expect(section(at(128))).toContain(at(128));
    expect(section(at(129))).toContain("(unknown type)");
  });
  it("the longest alert fits Slack's section and Telegram's message", () => {
    const worst = buildMismatchAlert({
      ...input(`a.${"b".repeat(126)}`),
      failedChecks: Array.from({ length: 5000 }, () => `c${"x".repeat(63)}`),
    });
    expect(
      JSON.stringify(renderAlertSlack(worst).blocks[0]?.text?.text).length,
    ).toBeLessThanOrEqual(SLACK_SECTION_MAX);
    expect(renderAlertTelegram(worst).text.length).toBeLessThanOrEqual(4096);
  });
});

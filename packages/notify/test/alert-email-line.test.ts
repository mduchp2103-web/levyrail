// R3-4 follow-up (#2839): no line of the alert e-mail passes SMTP's 998 characters, whatever link
// `isAlertUrl` admits, and a link that does not fit never costs the alert itself.
import { describe, expect, it } from "vitest";
import { buildMismatchAlert, isAlertUrl, renderAlertEmail } from "../src/index.js";

const urlOf = (length: number) => {
  const base = "https://app.example.com/receipts/";
  return base + "a".repeat(length - base.length);
};
const mail = (receiptUrl: string) =>
  renderAlertEmail(
    buildMismatchAlert({
      actionType: "stripe.refund",
      claimedBy: "report",
      failedChecks: Array.from({ length: 12 }, () => "c".repeat(64)),
      recordedAt: "2026-12-31T10:00:00Z",
      receiptUrl,
    }),
  ).text.split("\n");

describe("the lines of the alert e-mail", () => {
  it("stay within 998 characters for every length of link the alert admits", () => {
    for (const n of [60, 984, 985, 986, 998, 999, 1_500, 2_048]) {
      const url = urlOf(n);
      expect(isAlertUrl(url)).toBe(true);
      const lines = mail(url);
      expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(998);
      expect(lines).toContain("Action: stripe.refund");
    }
    expect(isAlertUrl(urlOf(2_049))).toBe(false);
  });

  it("show a link whole or not at all", () => {
    expect(mail(urlOf(985))).toContain(`The receipt: ${urlOf(985)}`);
    expect(mail(urlOf(986))).toContain(urlOf(986));
    expect(mail(urlOf(998))).toContain(urlOf(998));
    const tooLong = mail(urlOf(999)).join("\n");
    expect(tooLong).not.toContain("https://");
    expect(tooLong).toContain("Open the receipt in the dashboard.");
  });
});

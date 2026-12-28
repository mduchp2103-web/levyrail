import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Report } from "../src/Report.js";
import type { MonthlyReport } from "../src/report.js";

/**
 * C9 (ops #5 8114418595 §2, after C2 on #2595): the agency's report names its three state counts
 * as the monthly mail does: what did not run and why, and what Levyrail's own check did not find.
 * Same server totals, same order; nothing shown that the server did not give. Two orgs.
 */
afterEach(cleanup);

const DEC_8 = () => new Date("2026-12-08T10:00:00Z");

function report(org: "a" | "b"): MonthlyReport {
  const a = org === "a";
  return {
    month: "2026-12",
    generated_at: "2026-12-08T09:00:00Z",
    totals: {
      proposed: a ? 6 : 2,
      approved_by_person: a ? 3 : 1,
      refused_by_person: 0,
      refused_by_policy: 0,
      succeeded: a ? 4 : 1,
      failed: 0,
      unknown: 0,
      in_progress: 0,
      succeeded_by_evidence: { verified: 0, observed: a ? 4 : 1, self_reported: 0 },
      invalidated: a ? 1 : 0,
      expired: a ? 3 : 0,
      verification_failed: a ? 2 : 1,
    },
    cost: [],
    x402_payments: [],
    budget: null,
    rows: [],
    more: false,
  };
}

const count = (label: string) =>
  screen.queryByText(label, { selector: "dt" })?.nextElementSibling?.textContent;

describe("the agency report's state counts, in the mail's words", () => {
  it.each([
    ["a", "1", "3", "2"],
    ["b", "0", "0", "1"],
  ] as const)(
    "org %s: each count under its new name, the old names gone",
    async (org, inv, exp, failed) => {
      render(<Report api={{ getReport: () => Promise.resolve(report(org)) }} now={DEC_8} />);
      await screen.findByText("Approved by a person", { selector: "dt" });
      expect(count("Did not run, because it changed")).toBe(inv);
      expect(count("Did not run in time")).toBe(exp);
      expect(count("Levyrail's check did not find what was declared")).toBe(failed);
      for (const old of [
        "Invalidated by a change",
        "Expired before it ran",
        "Levyrail's read did not match",
      ])
        expect(screen.queryByText(old)).toBeNull();
    },
  );
});

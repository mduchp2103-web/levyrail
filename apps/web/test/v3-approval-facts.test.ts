import { describe, expect, it } from "vitest";
import { groupThousands, offerEnds, whyItWaits } from "../src/approval-facts.js";

/**
 * Web v3, the approval page's facts (C12's approval.html, the maintainer's 8101556059): money with
 * thousands grouping (string work beside `formatMicros`, no rounding, hard rule 1), the end of the
 * offer as an absolute UTC time, and why the action waits, from the receipt's own `policy` block.
 */
describe("groupThousands: display only, no rounding", () => {
  it.each([
    ["2500.00", "2,500.00"],
    ["25.00", "25.00"],
    ["1234567.000001", "1,234,567.000001"],
    ["-1000.5", "-1,000.5"],
    ["0.01", "0.01"],
    ["100", "100"],
  ])("%s → %s", (text, shown) => {
    expect(groupThousands(text)).toBe(shown);
  });

  it("leaves anything that is not a plain decimal alone", () => {
    expect(groupThousands("not a number")).toBe("not a number");
    expect(groupThousands("1e9")).toBe("1e9");
  });
});

describe("offerEnds: an absolute UTC time that does not go stale", () => {
  const now = new Date("2026-12-26T14:02:00Z");

  it("the same day: the time and the minutes left", () => {
    expect(offerEnds("2026-12-26T14:20:00Z", now)).toEqual({
      at: "14:20 UTC",
      left: "18 min left",
    });
  });

  it("another day: the date too; hours under a day, then whole days up to 30 (C12 8103041273)", () => {
    expect(offerEnds("2026-12-27T09:05:00Z", now)).toEqual({
      at: "27 Dec 09:05 UTC",
      left: "19 h left",
    });
    expect(offerEnds("2026-12-28T09:05:00Z", now)?.left).toBe("in 1 day");
    expect(offerEnds("2026-12-29T15:00:00Z", now)?.left).toBe("in 3 days");
    expect(offerEnds("2027-01-25T14:02:00Z", now)?.left).toBe("in 30 days");
  });

  it("more than 30 days away: only the absolute time, no relative part", () => {
    expect(offerEnds("2099-01-01T00:00:00Z", now)).toEqual({
      at: "1 Jan 2099 00:00 UTC",
      left: null,
    });
  });

  it("another year: the year too, so a far end never reads as this year's", () => {
    expect(offerEnds("2027-01-01T00:00:00Z", now)?.at).toBe("1 Jan 2027 00:00 UTC");
  });

  it("an offer that has ended says so", () => {
    expect(offerEnds("2026-12-26T13:00:00Z", now)).toEqual({
      at: "13:00 UTC",
      left: "Time is up: this version can no longer be approved.",
    });
  });

  it("no end, or an unreadable one: nothing is invented", () => {
    expect(offerEnds(null, now)).toBeNull();
    expect(offerEnds("soon", now)).toBeNull();
  });
});

describe("whyItWaits: only what the receipt's policy block says; a rule id apart, for code style (C9)", () => {
  it("no policy set", () => {
    expect(
      whyItWaits({
        version: null,
        decision: "REQUIRE_APPROVAL",
        matched_rules: [],
        document_hash: null,
        reason: "no_policy",
      }),
    ).toEqual([{ text: "No policy is set, so every action waits for a person." }]);
  });

  it("the rules that asked for a person, by name", () => {
    expect(
      whyItWaits({
        version: 3,
        decision: "REQUIRE_APPROVAL",
        matched_rules: ["refund-over-100", "new-agent"],
        document_hash: "a".repeat(64),
      }),
    ).toEqual([
      { text: "Policy version 3: rule ", rule: "refund-over-100", after: " asks for a person." },
      { text: "Policy version 3: rule ", rule: "new-agent", after: " asks for a person." },
    ]);
  });

  it("no rule matched: the policy's default", () => {
    expect(
      whyItWaits({
        version: 2,
        decision: "REQUIRE_APPROVAL",
        matched_rules: [],
        document_hash: "b".repeat(64),
      }),
    ).toEqual([
      { text: "Policy version 2: no rule allowed it, so it waits for a person by default." },
    ]);
  });

  it("a decision that is not a wait gives no reason to wait", () => {
    expect(
      whyItWaits({
        version: 2,
        decision: "ALLOW",
        matched_rules: ["x"],
        document_hash: "c".repeat(64),
      }),
    ).toEqual([]);
    expect(whyItWaits(undefined)).toEqual([]);
  });
});

// ADR-027 §2.2 and §3.1 (AC-W5, W6, W7, W8's date part, W10): the weekly report e-mail as a pure function.
// Proved: a week with no action still says "No actions this week."; a pending cost is a count with the word
// "pending", never an amount of 0, and an amount is written exactly from its integer string (never a JS
// number); the whole message holds the org's name once in the body and never in the subject, one link built
// from the configured origin with no query, no other URL or address, and none of the words "audited" or
// "compliant"; a name with control, bidirectional or tag characters is cleaned and cut to 80; the week is a
// Monday and across a month or a year end is named whole; a bad origin, date or count is refused.
import { describe, expect, it } from "vitest";
import { type WeeklyReportInput, buildWeeklyReportEmail, cleanOrgName } from "../src/index.js";

const base: WeeklyReportInput = {
  orgName: "Acme Client",
  weekStart: "2026-12-07",
  totals: {
    proposed: 12,
    approvedByPerson: 7,
    refusedByPerson: 1,
    refusedByPolicy: 2,
    succeeded: 8,
    failed: 1,
    unknown: 1,
    inProgress: 2,
    succeededByEvidence: { verified: 5, observed: 2, selfReported: 1 },
    invalidated: 0,
    expired: 0,
    verificationFailed: 0,
  },
  cost: [
    {
      currency: "USD",
      meteredMicros: "1500000",
      selfReportedMicros: "500000",
      reconciledMicros: "0",
      pendingActions: 3,
    },
  ],
  x402Payments: 0,
  dashboardOrigin: "https://app.example.test",
};
const empty = {
  ...base,
  totals: {
    proposed: 0,
    approvedByPerson: 0,
    refusedByPerson: 0,
    refusedByPolicy: 0,
    succeeded: 0,
    failed: 0,
    unknown: 0,
    inProgress: 0,
    succeededByEvidence: { verified: 0, observed: 0, selfReported: 0 },
    invalidated: 0,
    expired: 0,
    verificationFailed: 0,
  },
  cost: [],
};

describe("buildWeeklyReportEmail", () => {
  it("names the workspace once in the body, the period in the subject, never the name in the subject", () => {
    const m = buildWeeklyReportEmail(base);
    expect(m.subject).toBe("Levyrail weekly report, 2026-12-07 to 2026-12-13 (UTC)");
    expect(m.subject).not.toContain("Acme");
    expect(m.text.match(/Workspace: Acme Client/g)).toHaveLength(1);
    expect(m.text.split("Acme")).toHaveLength(2);
    expect(m.text).toContain("Period: 2026-12-07 to 2026-12-13 (UTC)");
  });

  it("states the counts with the words of the report, ended states never merged (AC-W4's text part)", () => {
    const t = buildWeeklyReportEmail(base).text;
    for (const line of [
      "Proposed: 12",
      "Approved by a person: 7",
      "Refused by a person: 1",
      "Refused by policy: 2",
      "Ended SUCCEEDED: 8 (verified 5, observed 2, self-reported 1)",
      "Ended FAILED: 1",
      "Ended UNKNOWN: 1",
      "Still in progress: 2",
    ])
      expect(t, line).toContain(line);
  });

  it("a week with no action still says so (AC-W6)", () => {
    const m = buildWeeklyReportEmail(empty);
    expect(m.text).toContain("No actions this week.");
    expect(m.text).toContain("Workspace: Acme Client");
    expect(m.text).toContain("Report: https://app.example.test/report");
    expect(m.text).not.toContain("Proposed:");
  });

  it("a pending cost is a count with the word pending, never an amount of 0 (AC-W5)", () => {
    const t = buildWeeklyReportEmail(base).text;
    expect(t).toContain("Actions with cost pending: 3");
    expect(t).toContain("Metered, not yet checked against a bill: 1.50 USD");
    expect(t).toContain("Of which self-reported: 0.50 USD");
    // the reconciled figure is an amount as the report page shows it; the pending actions are only counted
    expect(t).toContain("Reconciled with the provider's bill: 0.00 USD");
    expect(t).not.toMatch(/pending[^\n]*0\.00/);
  });

  it("money is exact from the integer string, whatever its size, and never goes through a number", () => {
    const big = "123456789012345678901234";
    const t = buildWeeklyReportEmail({
      ...base,
      cost: [
        {
          currency: "EUR",
          meteredMicros: big,
          selfReportedMicros: "1",
          reconciledMicros: "999999999999999999999999",
          pendingActions: 0,
        },
      ],
    }).text;
    expect(t).toContain("Metered, not yet checked against a bill: 123456789012345678.901234 EUR");
    expect(t).toContain("Of which self-reported: 0.000001 EUR");
    expect(t).toContain("provider's bill: 999999999999999999.999999 EUR");
  });

  it("an amount that is not an integer string, or a currency out of form, is refused", () => {
    for (const bad of ["1e6", "-1", "1.5", "01", "", " 5"])
      expect(() =>
        buildWeeklyReportEmail({
          ...base,
          cost: [{ ...(base.cost[0] as object), meteredMicros: bad } as (typeof base.cost)[0]],
        }),
      ).toThrow(RangeError);
    expect(() =>
      buildWeeklyReportEmail({
        ...base,
        cost: [{ ...(base.cost[0] as object), currency: "usd" } as (typeof base.cost)[0]],
      }),
    ).toThrow(RangeError);
  });

  it("x402 payments are a count only, said to be self-reported and outside the amounts", () => {
    const t = buildWeeklyReportEmail({ ...base, x402Payments: 4 }).text;
    expect(t).toContain("x402 payments reported by agents: 4");
    expect(t).toContain("self-reported");
    expect(buildWeeklyReportEmail(base).text).not.toContain("x402");
  });

  it("holds one link built from the origin, no query, no other URL or address, no forbidden words (AC-W7, rule 10)", () => {
    const m = buildWeeklyReportEmail({ ...base, x402Payments: 2 });
    const whole = `${m.subject}\n${m.text}`;
    expect(whole.match(/https?:\/\/\S+/g)).toEqual(["https://app.example.test/report"]);
    expect(whole).not.toContain("@");
    expect(whole).not.toMatch(/[?&=#]\w+=|<|>|\bimg\b|pixel|track/i);
    expect(whole).not.toMatch(/audited|compliant|compliance/i);
    expect(whole).toContain("Notifications settings");
  });

  it("the week is named whole across a month and across a year end", () => {
    expect(buildWeeklyReportEmail({ ...base, weekStart: "2026-11-30" }).subject).toContain(
      "2026-11-30 to 2026-12-06 (UTC)",
    );
    expect(buildWeeklyReportEmail({ ...base, weekStart: "2026-12-28" }).subject).toContain(
      "2026-12-28 to 2027-01-03 (UTC)",
    );
    expect(buildWeeklyReportEmail({ ...base, weekStart: "2028-02-28" }).subject).toContain(
      "2028-02-28 to 2028-03-05 (UTC)",
    );
  });

  it("a start that is not a Monday, not a date or not a real date is refused", () => {
    for (const bad of [
      "2026-12-08",
      "2026-12-06",
      "2026-13-01",
      "2026-02-30",
      "26-12-07",
      "",
      "2026-12-07T00:00",
    ])
      expect(() => buildWeeklyReportEmail({ ...base, weekStart: bad }), bad).toThrow(RangeError);
  });

  it("every figure is checked even when the week has no action, and an empty week holds no cost or x402", () => {
    for (const bad of [-5, 1.5, Number.NaN, -0])
      expect(() => buildWeeklyReportEmail({ ...empty, x402Payments: bad }), String(bad)).toThrow(
        RangeError,
      );
    expect(() => buildWeeklyReportEmail({ ...empty, x402Payments: 1 })).toThrow(RangeError);
    expect(() => buildWeeklyReportEmail({ ...empty, cost: base.cost })).toThrow(RangeError);
    expect(() =>
      buildWeeklyReportEmail({ ...empty, totals: { ...empty.totals, failed: -1 } }),
    ).toThrow(RangeError);
    expect(() =>
      buildWeeklyReportEmail({
        ...base,
        cost: [{ ...(base.cost[0] as object), pendingActions: -1 } as (typeof base.cost)[0]],
      }),
    ).toThrow(RangeError);
    expect(() =>
      buildWeeklyReportEmail({
        ...base,
        totals: {
          ...base.totals,
          succeededByEvidence: { verified: -1, observed: 0, selfReported: 0 },
        },
      }),
    ).toThrow(RangeError);
  });

  it("a currency whose actions are all pending shows its zero amounts and the pending count (rule 7)", () => {
    const t = buildWeeklyReportEmail({
      ...base,
      cost: [
        {
          currency: "USD",
          meteredMicros: "0",
          selfReportedMicros: "0",
          reconciledMicros: "0",
          pendingActions: 4,
        },
      ],
    }).text;
    expect(t).toContain("Actions with cost pending: 4");
    expect(t).toContain("Reconciled with the provider's bill: 0.00 USD");
  });

  it("with no cost at all it says so", () => {
    expect(buildWeeklyReportEmail({ ...base, cost: [] }).text).toContain("No cost recorded.");
  });

  it("the org name is the one piece of tenant text: it can carry text of its own, and only on its line", () => {
    const t = buildWeeklyReportEmail({ ...base, orgName: "https://evil.example/x" }).text;
    expect(t.split("\n").filter((l) => l.includes("evil.example"))).toEqual([
      "Workspace: https://evil.example/x",
    ]);
  });

  it("the origin is https (or http://localhost), without a path, userinfo or query", () => {
    for (const ok of [
      "https://app.levyrail.com",
      "https://app.example.test:8443",
      "http://localhost",
      "http://localhost:5173",
    ])
      expect(() => buildWeeklyReportEmail({ ...base, dashboardOrigin: ok }), ok).not.toThrow();
    for (const bad of [
      "http://app.example.test",
      "https://app.example.test/",
      "https://app.example.test/path",
      "https://user@app.example.test",
      "https://app.example.test?x=1",
      "https://app",
      "https://app.example.test:99999",
      "https://app.example.test:0",
      "javascript:alert(1)",
      "",
    ])
      expect(() => buildWeeklyReportEmail({ ...base, dashboardOrigin: bad }), bad).toThrow(
        RangeError,
      );
  });

  it("a count that is negative, fractional or too large is refused", () => {
    for (const bad of [-1, 1.5, Number.NaN, 1e12])
      expect(() =>
        buildWeeklyReportEmail({ ...base, totals: { ...base.totals, proposed: bad } }),
      ).toThrow(RangeError);
  });
});

describe("cleanOrgName (AC-W10)", () => {
  it("removes control, bidirectional and tag characters, and keeps the rest", () => {
    expect(cleanOrgName("Ac\u0000me\u202E Cl\u2066ient\u{E0041}")).toBe("Ac me Cl ient");
    expect(cleanOrgName("Acme\nClient\r\nLtd")).toBe("Acme Client Ltd");
    expect(cleanOrgName("  spaced   out  ")).toBe("spaced out");
    expect(cleanOrgName("Zażółć 日本語 💥")).toBe("Zażółć 日本語 💥");
  });

  it("keeps a zero-width joiner and non-joiner, as the report page does", () => {
    expect(cleanOrgName("👨\u200D👩\u200D👧")).toBe("👨\u200D👩\u200D👧");
    expect(cleanOrgName("fa\u200Cb")).toBe("fa\u200Cb");
  });

  it("removes every character of the ADR-027 §2.8 set, one by one, and nothing else", () => {
    const hidden = [
      0x0000, 0x001f, 0x007f, 0x0085, 0x009f, 0x061c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a,
      0x202e, 0x2066, 0x2069, 0xe0000, 0xe0041, 0xe007f,
    ];
    for (const cp of hidden)
      expect(cleanOrgName(`a${String.fromCodePoint(cp)}b`), cp.toString(16)).toBe("a b");
  });

  it("a lone surrogate becomes U+FFFD, never a broken string", () => {
    expect(cleanOrgName("a\ud800b")).toBe("a\ufffdb");
  });

  it("is cut to 80 characters, by code point, never in the middle of one", () => {
    expect(Array.from(cleanOrgName("x".repeat(200)))).toHaveLength(80);
    const emoji = cleanOrgName("💥".repeat(200));
    expect(Array.from(emoji)).toHaveLength(80);
    expect(emoji).toBe("💥".repeat(80));
  });

  it("a name that is empty after cleaning reads as (no name)", () => {
    expect(cleanOrgName("")).toBe("(no name)");
    expect(cleanOrgName("\u202E\u0000 ")).toBe("(no name)");
  });

  it("the cleaned name is what the body holds, and the subject never does", () => {
    const m = buildWeeklyReportEmail({ ...base, orgName: `Evil\u202E ${"y".repeat(200)}` });
    const line = m.text.split("\n").find((l) => l.startsWith("Workspace: ")) ?? "";
    expect(Array.from(line.slice("Workspace: ".length)).length).toBeLessThanOrEqual(80);
    expect(line).not.toContain("\u202E");
    expect(m.subject).not.toContain("Evil");
  });
});

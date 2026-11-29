// LEV-014: public schemas of the budget check and the operator resolution of an UNKNOWN
// (docs/api-spec-v1.md §4.4, §4.7). Every negative case changes one field of a valid example,
// so it can only fail for the reason its name gives.
import {
  BudgetStatus,
  ResolveUnknownRequest,
  ResolveUnknownResponse,
} from "../../packages/contracts/src/api/index.js";
import { describe, expect, it } from "vitest";

const ID = "01900000-0000-7000-8000-000000000000";

interface Parser {
  safeParse(value: unknown): { success: boolean };
}
const ok = (schema: Parser, value: unknown) => schema.safeParse(value).success;
const without = (o: object, field: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== field));

const budget = {
  budget_id: ID,
  currency: "USD",
  period: { start: "2026-12-01T00:00:00Z", end: "2027-01-01T00:00:00Z" },
  limit_micros: "10000000",
  spent_micros: "8341",
  held_micros: "250000",
  available_micros: "9741659",
  blocked: false,
  blocked_reason: null,
};
const resolve = { resolution: "confirmed_not_written", note: "checked the target system" };
const resolved = { action_id: ID, execution_status: "SUCCEEDED", evidence_level: "self_reported" };

describe("budget check", () => {
  const parse = (over: object) => ok(BudgetStatus, { ...budget, ...over });

  it("accepts the example and a negative available after an overage", () => {
    expect(parse({})).toBe(true);
    expect(parse({ available_micros: "-120000" })).toBe(true);
    expect(parse({ blocked: true, blocked_reason: "overage", available_micros: "-120000" })).toBe(
      true,
    );
  });

  it("lets only available be negative, and holds every amount as a canonical string", () => {
    for (const field of ["limit_micros", "spent_micros", "held_micros"])
      for (const bad of ["-1", "-0", "00", "0123", 8341, "0.25", "1e3", " 1", "1\n"])
        expect(parse({ [field]: bad }), `${field} ${String(bad)}`).toBe(false);
    for (const bad of ["-0", "00", "-05", 1, "1.5", "+1", "１２３"])
      expect(parse({ available_micros: bad }), String(bad)).toBe(false);
  });

  it("does not bound the digits of an answer: the database column has no bound", () => {
    expect(parse({ limit_micros: "9".repeat(40) })).toBe(true);
    expect(parse({ available_micros: `-${"9".repeat(40)}` })).toBe(true);
  });

  it("is blocked exactly when it has a reason (budgets_block_reason)", () => {
    expect(parse({ blocked: true, blocked_reason: null })).toBe(false);
    expect(parse({ blocked: false, blocked_reason: "overage" })).toBe(false);
  });

  it("requires every field, a UUID, a three-letter upper-case currency and a UTC time", () => {
    for (const field of Object.keys(budget))
      expect(ok(BudgetStatus, without(budget, field)), `without ${field}`).toBe(false);
    // With blocked: true the cross-field rule alone would let a missing reason through.
    expect(ok(BudgetStatus, { ...without(budget, "blocked_reason"), blocked: true })).toBe(false);
    expect(parse({ budget_id: "not-a-uuid" })).toBe(false);
    for (const bad of ["usd", "US", "USDX", ""]) expect(parse({ currency: bad }), bad).toBe(false);
    // An answer is UTC (spec §1.5): no missing zone, and no offset either.
    for (const start of ["2026-12-01T00:00:00", "2026-12-01T07:00:00+07:00"])
      expect(parse({ period: { start, end: "2027-01-01T00:00:00Z" } }), start).toBe(false);
    expect(
      parse({ period: { start: "2026-12-01T00:00:00Z", end: "2027-01-01T07:00:00+07:00" } }),
    ).toBe(false);
    expect(parse({ blocked: "true" })).toBe(false);
  });

  it("has a period that ends after it starts, compared as instants, and names no tenant", () => {
    const period = (start: string, end: string) => parse({ period: { start, end } });
    expect(period("2026-12-10T10:00:00Z", "2026-12-10T10:00:01Z")).toBe(true);
    expect(period("2026-12-10T10:00:00Z", "2026-12-10T10:00:00Z")).toBe(false);
    expect(period("2027-01-01T00:00:00Z", "2026-12-10T10:00:00Z")).toBe(false);
    // As text "...:00Z" sorts after "...:00.5Z" ("Z" is after "."): a string comparison gets both
    // of these wrong, an instant comparison gets them right.
    expect(period("2026-12-10T10:00:00Z", "2026-12-10T10:00:00.5Z")).toBe(true);
    expect(period("2026-12-10T10:00:00.5Z", "2026-12-10T10:00:00Z")).toBe(false);
    expect(parse({ org_id: ID })).toBe(false);
    expect(parse({ period: { ...budget.period, org_id: ID } })).toBe(false);
  });
});

describe("operator resolution of an UNKNOWN: request", () => {
  const parse = (over: object) => ok(ResolveUnknownRequest, { ...resolve, ...over });

  it("accepts its example, and refuses a principal or any unknown field", () => {
    expect(ok(ResolveUnknownRequest, resolve)).toBe(true);
    for (const field of ["org_id", "client_id", "agent_id", "user_id", "extra"])
      expect(ok(ResolveUnknownRequest, { ...resolve, [field]: ID }), field).toBe(false);
  });

  it("takes one of two resolutions and requires both fields", () => {
    expect(parse({ resolution: "confirmed_executed" })).toBe(true);
    for (const bad of ["confirmed_failed", "CONFIRMED_EXECUTED", "", null])
      expect(parse({ resolution: bad }), String(bad)).toBe(false);
    expect(ok(ResolveUnknownRequest, without(resolve, "note"))).toBe(false);
    expect(ok(ResolveUnknownRequest, without(resolve, "resolution"))).toBe(false);
  });

  it("counts the note in characters after NFC and LF", () => {
    expect(parse({ note: "x".repeat(1000) })).toBe(true);
    expect(parse({ note: "x".repeat(1001) })).toBe(false);
    expect(parse({ note: "é".repeat(1001) })).toBe(false);
    expect(parse({ note: "e\u0301".repeat(600) })).toBe(true); // 600 characters after NFC
    expect(parse({ note: "\u{1F600}".repeat(1000) })).toBe(true); // one character each, not two
    expect(parse({ note: "\u{1F600}".repeat(1001) })).toBe(false);
    expect(parse({ note: `${"a".repeat(999)}\r\n` })).toBe(true); // CRLF is one LF: 1000
    expect(parse({ note: "שּׁ".repeat(1000) })).toBe(false); // expands under NFC
  });

  it("allows line breaks and tabs and a lone CR, which becomes an LF", () => {
    for (const good of ["line one\n\tline two", "a\rb", "a\r\nb"])
      expect(parse({ note: good }), JSON.stringify(good)).toBe(true);
  });

  it("refuses control characters, which the database cannot store or would hide", () => {
    for (const bad of ["a\u0000b", "a\u0007b", "a\u007fb", "a\u0085b", "a\u009bb"])
      expect(parse({ note: bad }), JSON.stringify(bad)).toBe(false);
  });

  it("refuses an unpaired surrogate, which is not valid Unicode", () => {
    for (const bad of ["ok\ud800", "\udc00a", "\ud83d"])
      expect(parse({ note: bad }), JSON.stringify(bad)).toBe(false);
    expect(parse({ note: "ok \u{1F600}" })).toBe(true);
  });

  it("refuses direction-changing and invisible tag characters, which let a note show another text", () => {
    const hidden = [
      "ok \u202enot written",
      "a\u202ab\u202c",
      "\u2066x\u2069",
      "ok\u{e0041}\u{e0042}",
      "\u{e007f}x",
    ];
    for (const bad of hidden) expect(parse({ note: bad }), JSON.stringify(bad)).toBe(false);
    for (const good of [
      "\u0645\u0631\u062d\u0628\u0627 ok",
      "\u05e9\u05dc\u05d5\u05dd 1",
      "ok \u200fok",
    ])
      expect(parse({ note: good }), JSON.stringify(good)).toBe(true); // right-to-left text itself is fine
  });

  it("refuses every code point of the bidi and tag ranges, and none just outside them", () => {
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const refused = [
      ...range(0x202a, 0x202e),
      ...range(0x2066, 0x2069),
      ...range(0xe0000, 0xe007f),
    ];
    for (const cp of refused)
      expect(parse({ note: `ok${String.fromCodePoint(cp)}ok` }), cp.toString(16)).toBe(false);
    for (const cp of [0x2029, 0x202f, 0x2065, 0x206a, 0xe0080])
      expect(parse({ note: `ok${String.fromCodePoint(cp)}ok` }), cp.toString(16)).toBe(true);
  });

  it("refuses a note that only looks empty", () => {
    const blank = ["", "   ", "\n\t", "\u200b", "\u3000", "\u00ad", "\ufeff", "\ufe0f"];
    blank.push("\u0301\u0301", "\u3164", "\u115f", "\u1160", "\uffa0", "\u2800");
    for (const bad of blank) expect(parse({ note: bad }), JSON.stringify(bad)).toBe(false);
    expect(parse({ note: "\u3164 ok" })).toBe(true); // a filler beside real text is fine
  });
});

describe("operator resolution of an UNKNOWN: answer", () => {
  const answer = (over: object) => ok(ResolveUnknownResponse, { ...resolved, ...over });

  it("is FAILED or SUCCEEDED with the operator's self-reported evidence, nothing else", () => {
    expect(answer({})).toBe(true);
    expect(answer({ execution_status: "FAILED" })).toBe(true);
    for (const bad of ["UNKNOWN", "NOT_STARTED", "DISPATCHING", "DONE"])
      expect(answer({ execution_status: bad }), bad).toBe(false);
    // `verified` on an action that did not execute is the escape of 29/11 (issue #193).
    for (const bad of [null, "observed", "verified", "trusted"])
      expect(answer({ evidence_level: bad }), String(bad)).toBe(false);
  });

  it("is strict, and the action id is a UUID", () => {
    expect(answer({ extra: 1 })).toBe(false);
    expect(answer({ action_id: "x" })).toBe(false);
    expect(ok(ResolveUnknownResponse, without(resolved, "evidence_level"))).toBe(false);
  });
});

// ADR-027 amendment of 25/12/2026 (finding T19, R3-5): a CSV cell also replaces the invisible
// characters U+200B (zero width space), U+2060 (word joiner) and U+FEFF with U+FFFD. U+200C and
// U+200D (the joiners some scripts need) stay.
import { describe, expect, it } from "vitest";
import { csvField } from "../src/report-csv.js";

describe("csvField, the invisible characters of ADR-027 §2.8", () => {
  it.each([
    ["200B", "\u200B"],
    ["2060", "\u2060"],
    ["FEFF", "\uFEFF"],
  ])("replaces U+%s with U+FFFD", (_code, c) => {
    expect(csvField(`a${c}b`)).toBe('"a\uFFFDb"');
  });
  it("hides no formula behind them", () => {
    expect(csvField("\u200B=1+1")).toBe('"\uFFFD=1+1"');
  });
  it.each([
    ["200C", "\u200C"],
    ["200D", "\u200D"],
  ])("keeps the joiner U+%s", (_code, c) => {
    expect(csvField(`a${c}b`)).toBe(`"a${c}b"`);
  });
});

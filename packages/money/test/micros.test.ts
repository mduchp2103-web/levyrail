import { describe, expect, it } from "vitest";
import { MICROS_STRICT_MAX_LENGTH, parseMicrosStrict } from "../src/index.js";

describe("parseMicrosStrict", () => {
  it.each([
    ["10", 10_000_000n],
    ["10.00", 10_000_000n],
    ["10.000000", 10_000_000n],
    ["10.49", 10_490_000n],
    ["0.000001", 1n],
    ["0", 0n],
    ["007.5", 7_500_000n],
    ["1.1", 1_100_000n],
    ["9223372036854.775807", 9_223_372_036_854_775_807n],
  ])("reads %s as %s micros", (input, micros) => {
    expect(parseMicrosStrict(input)).toBe(micros);
  });

  it.each([
    ["more than six fraction digits", "10.0000001"],
    ["exponent", "1e1"],
    ["capital exponent", "1E1"],
    ["minus sign", "-10.00"],
    ["plus sign", "+10.00"],
    ["leading space", " 10"],
    ["trailing space", "10 "],
    ["newline", "10\n"],
    ["empty", ""],
    ["point only", "."],
    ["no integer part", ".5"],
    ["no fraction digits", "10."],
    ["two points", "1.2.3"],
    ["thousands separator", "1,000.00"],
    ["comma decimal", "10,49"],
    ["Arabic-Indic digit", "١٠"],
    ["full-width digit", "１０"],
    ["hex", "0x10"],
    ["word", "NaN"],
    ["infinity", "Infinity"],
  ])("refuses %s", (_name, input) => {
    expect(parseMicrosStrict(input)).toBeNull();
  });

  it("accepts exactly 25 characters and refuses 26", () => {
    expect(MICROS_STRICT_MAX_LENGTH).toBe(25);
    const ok = "1".repeat(MICROS_STRICT_MAX_LENGTH);
    expect(ok).toHaveLength(25);
    expect(parseMicrosStrict(ok)).toBe(BigInt(ok) * 1_000_000n);
    const withFraction = "1".repeat(18) + "." + "1".repeat(6);
    expect(withFraction).toHaveLength(25);
    expect(parseMicrosStrict(withFraction)).toBe(BigInt("1".repeat(24)));
    expect(parseMicrosStrict("1".repeat(26))).toBeNull();
    expect(parseMicrosStrict("0".repeat(26))).toBeNull();
  });

  it.each([[10], [10.5], [10n], [null], [undefined], [{}], [["10"]], [true], [NaN]])(
    "refuses a non-string (%s)",
    (input) => {
      expect(parseMicrosStrict(input)).toBeNull();
    },
  );

  it("keeps precision a JS number would lose", () => {
    expect(parseMicrosStrict("9007199254740993.000001")).toBe(9_007_199_254_740_993_000_001n);
  });

  it("is exact and never rounds: no input gives a value between two micro-units", () => {
    for (let i = 0; i < 1000; i += 7) {
      const frac = String(i).padStart(6, "0");
      expect(parseMicrosStrict(`3.${frac}`)).toBe(3_000_000n + BigInt(i));
    }
  });
});

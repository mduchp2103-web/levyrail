import { describe, expect, it } from "vitest";
import {
  add,
  amount,
  amountToRational,
  asset,
  compare,
  convert,
  div,
  equals,
  isZero,
  mul,
  negate,
  parseDecimal,
  rational,
  rationalToAmount,
  roundToScale,
  sub,
  sum,
  toDecimalString,
} from "../src/index.js";

const d = parseDecimal;

describe("rational", () => {
  it("normalizes sign, gcd and zero", () => {
    expect(rational(2n, -4n)).toEqual({ num: -1n, den: 2n });
    expect(rational(0n, -7n)).toEqual({ num: 0n, den: 1n });
    expect(rational(5n)).toEqual({ num: 5n, den: 1n });
    expect(() => rational(1n, 0n)).toThrow(RangeError);
  });

  it("€0.02 × 20% = 0.004 exactly", () => {
    const tax = mul(d("0.02"), d("0.20"));
    expect(tax).toEqual(rational(1n, 250n));
    expect(toDecimalString(tax, 3)).toBe("0.004");
    expect(isZero(tax)).toBe(false);
  });

  it("1/3 + 1/3 + 1/3 = 1", () => {
    const third = rational(1n, 3n);
    expect(equals(add(add(third, third), third), rational(1n))).toBe(true);
    expect(sum([third, third, third])).toEqual(rational(1n));
    expect(sum([])).toEqual(rational(0n));
  });

  it("sub, div, negate, compare", () => {
    expect(sub(d("1"), d("0.3"))).toEqual(d("0.7"));
    expect(div(d("1"), d("4"))).toEqual(d("0.25"));
    expect(() => div(d("1"), d("0"))).toThrow(RangeError);
    expect(negate(d("1.5"))).toEqual(d("-1.5"));
    expect(negate(d("0"))).toEqual(rational(0n));
    expect(compare(d("1"), d("2"))).toBe(-1);
    expect(compare(d("2"), d("1"))).toBe(1);
    expect(compare(d("2"), d("2.0"))).toBe(0);
  });
});

describe("parseDecimal", () => {
  it("is exact and ignores trailing zeros", () => {
    expect(d("1.10")).toEqual(d("1.1"));
    expect(d("0.020000")).toEqual(rational(1n, 50n));
    expect(d("-0.5")).toEqual(rational(-1n, 2n));
    expect(d("+3")).toEqual(rational(3n));
    expect(d("000123.4500")).toEqual(rational(24690n, 200n));
  });

  it.each(["", " 1", "1 ", "1.", ".5", "1e5", "0x10", "1,5", "--1", "NaN", "Infinity", "1.2.3"])(
    "rejects %j",
    (s) => {
      expect(() => d(s)).toThrow(SyntaxError);
    },
  );
});

describe("toDecimalString", () => {
  it("formats exactly", () => {
    expect(toDecimalString(d("1.5"), 2)).toBe("1.50");
    expect(toDecimalString(d("-0.004"), 3)).toBe("-0.004");
    expect(toDecimalString(d("42"), 0)).toBe("42");
    expect(toDecimalString(d("-0"), 2)).toBe("0.00");
  });

  it("throws instead of rounding", () => {
    expect(() => toDecimalString(rational(1n, 3n), 6)).toThrow(RangeError);
    expect(() => toDecimalString(d("0.004"), 2)).toThrow(RangeError);
    expect(() => toDecimalString(d("1"), -1)).toThrow(RangeError);
    expect(() => toDecimalString(d("1"), 1.5)).toThrow(RangeError);
  });
});

describe("roundToScale", () => {
  it("rejects an unknown mode instead of defaulting", () => {
    expect(() => roundToScale(d("2.5"), 0, "bankers" as never)).toThrow(RangeError);
  });

  it("brief examples", () => {
    expect(roundToScale(d("2.5"), 0, "half_even")).toEqual(d("2"));
    expect(roundToScale(d("-2.5"), 0, "half_up")).toEqual(d("-3"));
    expect(roundToScale(d("0.125"), 2, "half_even")).toEqual(d("0.12"));
  });

  const table: [string, Record<string, string>][] = [
    ["2.5", { half_up: "3", half_even: "2", half_down: "2", down: "2", up: "3" }],
    ["-2.5", { half_up: "-3", half_even: "-2", half_down: "-2", down: "-2", up: "-3" }],
    ["3.5", { half_up: "4", half_even: "4", half_down: "3", down: "3", up: "4" }],
    ["-3.5", { half_up: "-4", half_even: "-4", half_down: "-3", down: "-3", up: "-4" }],
    ["2.4", { half_up: "2", half_even: "2", half_down: "2", down: "2", up: "3" }],
    ["-2.6", { half_up: "-3", half_even: "-3", half_down: "-3", down: "-2", up: "-3" }],
    ["-2", { half_up: "-2", half_even: "-2", half_down: "-2", down: "-2", up: "-2" }],
  ];
  it.each(table)("%s to integer", (input, expected) => {
    for (const [mode, out] of Object.entries(expected)) {
      expect(roundToScale(d(input), 0, mode as never), mode).toEqual(d(out));
    }
  });
});

// Test-only assets; real ids and decimals live in @levyrail/assets.
const EUR = asset("swift:0/iso4217:EUR", 2);
const ETH = asset("eip155:8453/slip44:60", 18);
const SOL = asset("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/slip44:501", 9);
const USDC = asset("eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", 6);

describe("assets and amounts", () => {
  it("round-trips amounts", () => {
    const a = amount(1234n, EUR);
    expect(amountToRational(a)).toEqual(d("12.34"));
    expect(rationalToAmount(d("12.34"), EUR)).toEqual(a);
    expect(rationalToAmount(d("1"), ETH).minor).toBe(10n ** 18n);
    expect(() => rationalToAmount(d("0.004"), EUR)).toThrow(RangeError);
  });

  it("validates assets", () => {
    expect(SOL.decimals).toBe(9);
    expect(() => asset("", 2)).toThrow(RangeError);
    expect(() => asset("X", -1)).toThrow(RangeError);
  });

  it("convert returns unrounded rational", () => {
    const usdc = amount(1_000_001n, USDC); // 1.000001 USDC
    const r = convert(usdc, d("0.92"), EUR);
    expect(r).toEqual(d("0.92000092"));
    expect(() => rationalToAmount(r, EUR)).toThrow(RangeError);
  });
});

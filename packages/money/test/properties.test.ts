import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Rational,
  type RoundingMode,
  add,
  compare,
  div,
  equals,
  mul,
  parseDecimal,
  rational,
  roundToScale,
  sub,
  sum,
  toDecimalString,
} from "../src/index.js";

const RUNS = { numRuns: 1000 };
const big = fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n });
const den = fc.bigInt({ min: 1n, max: 10n ** 20n });
const rat: fc.Arbitrary<Rational> = fc.tuple(big, den).map(([n, d]) => rational(n, d));
const nonZero = rat.filter((r) => r.num !== 0n);
const scale = fc.integer({ min: 0, max: 20 });
const absR = (r: Rational): Rational => rational(r.num < 0n ? -r.num : r.num, r.den);

describe("properties", () => {
  it("results are always normalized", () => {
    fc.assert(
      fc.property(rat, rat, (a, b) => {
        for (const r of [add(a, b), mul(a, b)]) {
          expect(r.den > 0n).toBe(true);
          expect(rational(r.num, r.den)).toEqual(r);
        }
      }),
      RUNS,
    );
  });

  it("add and mul are commutative and associative", () => {
    fc.assert(
      fc.property(rat, rat, rat, (a, b, c) => {
        expect(add(a, b)).toEqual(add(b, a));
        expect(mul(a, b)).toEqual(mul(b, a));
        expect(add(add(a, b), c)).toEqual(add(a, add(b, c)));
        expect(mul(mul(a, b), c)).toEqual(mul(a, mul(b, c)));
      }),
      RUNS,
    );
  });

  it("a - b + b = a and (a / b) * b = a", () => {
    fc.assert(
      fc.property(rat, nonZero, (a, b) => {
        expect(add(sub(a, b), b)).toEqual(a);
        expect(mul(div(a, b), b)).toEqual(a);
      }),
      RUNS,
    );
  });

  it("sum is order independent", () => {
    fc.assert(
      fc.property(
        fc
          .array(rat, { maxLength: 20 })
          .chain((xs) =>
            fc.tuple(
              fc.constant(xs),
              fc.shuffledSubarray(xs, { minLength: xs.length, maxLength: xs.length }),
            ),
          ),
        ([xs, shuffled]) => {
          expect(sum(shuffled)).toEqual(sum(xs));
        },
      ),
      RUNS,
    );
  });

  it("parseDecimal(toDecimalString(x, s)) = x", () => {
    fc.assert(
      fc.property(big, scale, (units, s) => {
        const x = rational(units, 10n ** BigInt(s));
        expect(parseDecimal(toDecimalString(x, s))).toEqual(x);
      }),
      RUNS,
    );
  });

  const modes: RoundingMode[] = ["half_up", "half_even", "half_down", "down", "up"];
  it("roundToScale error bounds", () => {
    fc.assert(
      fc.property(rat, scale, fc.constantFrom(...modes), (x, s, mode) => {
        const rounded = roundToScale(x, s, mode);
        const unit = rational(1n, 10n ** BigInt(s));
        expect(toDecimalString(rounded, s)).toBeTypeOf("string");
        const err = absR(sub(rounded, x));
        if (mode.startsWith("half_")) {
          expect(compare(err, mul(unit, rational(1n, 2n)))).toBeLessThanOrEqual(0);
        } else {
          expect(compare(err, unit)).toBe(-1);
          // down never increases magnitude, up never decreases it
          const c = compare(absR(rounded), absR(x));
          expect(mode === "down" ? c <= 0 : c >= 0).toBe(true);
        }
        expect(equals(roundToScale(rounded, s, mode), rounded)).toBe(true);
      }),
      RUNS,
    );
  });
});

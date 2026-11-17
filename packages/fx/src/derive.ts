import { ONE, div, mul } from "@levyrail/money";
import type { FxRate } from "./rate.js";

/** Exact inverse: 1 quote = 1/rate base. Marked as derived. */
export function invert(r: FxRate): FxRate {
  return {
    base: r.quote,
    quote: r.base,
    rateDate: r.rateDate,
    rate: div(ONE, r.rate),
    derived: true,
    derivation: { kind: "inverted", of: r },
  };
}

/**
 * Exact cross rate through one intermediate currency: leg1 is base->X and leg2
 * is X->quote (invert a leg first if needed). Both legs are kept as evidence.
 */
export function crossRate(leg1: FxRate, leg2: FxRate): FxRate {
  if (leg1.quote !== leg2.base) {
    throw new RangeError(
      `Legs do not chain: ${leg1.base}->${leg1.quote} then ${leg2.base}->${leg2.quote}`,
    );
  }
  if (leg1.base === leg2.quote) {
    throw new RangeError(`Cross rate ${leg1.base}->${leg2.quote} is not a cross`);
  }
  if (leg1.rateDate !== leg2.rateDate) {
    throw new RangeError(`Legs are from different days: ${leg1.rateDate} and ${leg2.rateDate}`);
  }
  return {
    base: leg1.base,
    quote: leg2.quote,
    rateDate: leg1.rateDate,
    rate: mul(leg1.rate, leg2.rate),
    derived: true,
    derivation: { kind: "cross", via: leg1.quote, legs: [leg1, leg2] },
  };
}

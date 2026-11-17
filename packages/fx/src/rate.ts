import { type Rational, parseDecimal, rational, toDecimalString } from "@levyrail/money";

export const FX_SOURCES = ["ECB", "NBP"] as const;
export type FxSource = (typeof FX_SOURCES)[number];

export function isFxSource(s: string): s is FxSource {
  return (FX_SOURCES as readonly string[]).includes(s);
}

/** A rate exactly as the source published it: 1 `base` = `published` `quote`. */
export interface PublishedRate {
  source: FxSource;
  base: string;
  quote: string;
  /** Day the rate applies to (YYYY-MM-DD), as the source states it. */
  rateDate: string;
  /** Decimal string exactly as published, e.g. "0.5020". Never a `number`. */
  published: string;
  /** The source's own publication id, e.g. NBP table "213/A/NBP/2026"; null for ECB. */
  sourceRef: string | null;
}

/** How a rate was obtained. Anything other than `published` is derived by Levyrail. */
export type Derivation =
  | { kind: "published"; source: FxSource; published: string; sourceRef: string | null }
  | { kind: "inverted"; of: FxRate }
  | { kind: "cross"; via: string; legs: readonly [FxRate, FxRate] };

/** 1 `base` = `rate` `quote`, exact. */
export interface FxRate {
  base: string;
  quote: string;
  rateDate: string;
  rate: Rational;
  derived: boolean;
  derivation: Derivation;
}

const RATE_RE = /^\d+(?:\.\d+)?$/;
export const CURRENCY_RE = /^[A-Z]{3}$/;

/**
 * The published digits as an unreduced fraction (den = 10^decimals), so the
 * stored row keeps every digit, trailing zeros included: "0.5020" -> 5020/10000.
 */
export function sourceDigits(published: string): { num: bigint; den: bigint } {
  if (!RATE_RE.test(published)) {
    throw new SyntaxError(`Not a plain positive decimal rate: ${JSON.stringify(published)}`);
  }
  const value = parseDecimal(published);
  if (value.num === 0n) throw new RangeError("An exchange rate must be positive");
  const den = 10n ** BigInt(published.split(".")[1]?.length ?? 0);
  return { num: value.num * (den / value.den), den };
}

/** Inverse of `sourceDigits`: the decimal string exactly as the source published it. */
export function digitsToString(num: bigint, den: bigint): string {
  const scale = den.toString().length - 1;
  if (den !== 10n ** BigInt(scale)) {
    throw new RangeError(`Stored rate ${num}/${den} is not a published decimal`);
  }
  return toDecimalString(rational(num, den), scale);
}

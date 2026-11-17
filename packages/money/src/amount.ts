import { type Rational, mul, pow10, rational } from "./rational.js";

export interface Asset {
  readonly code: string;
  /** Number of decimal places of the smallest unit (not a money value). */
  readonly decimals: number;
}

/** Integer amount in the asset's smallest unit. */
export interface Amount {
  readonly minor: bigint;
  readonly asset: Asset;
}

export function asset(code: string, decimals: number): Asset {
  pow10(decimals);
  if (code.length === 0) throw new RangeError("Asset code must not be empty");
  return { code, decimals };
}

export const ASSETS = {
  USDC: asset("USDC", 6),
  EURC: asset("EURC", 6),
  EUR: asset("EUR", 2),
  USD: asset("USD", 2),
  PLN: asset("PLN", 2),
  SOL: asset("SOL", 9),
  ETH: asset("ETH", 18),
} as const;

export const amount = (minor: bigint, a: Asset): Amount => ({ minor, asset: a });

/** Value in major units (e.g. 1234 EUR minor → 12.34). */
export const amountToRational = (a: Amount): Rational => rational(a.minor, pow10(a.asset.decimals));

/** Throws if `r` is not exactly representable in the asset's smallest unit. */
export function rationalToAmount(r: Rational, a: Asset): Amount {
  const scaled = r.num * pow10(a.decimals);
  if (scaled % r.den !== 0n) {
    throw new RangeError(`${r.num}/${r.den} is not exact in ${a.code} (${a.decimals} decimals)`);
  }
  return { minor: scaled / r.den, asset: a };
}

/**
 * Converts to `toAsset` major units using `rate` (toAsset per 1 unit of source asset).
 * Result is exact and unrounded.
 */
export function convert(a: Amount, rate: Rational, toAsset: Asset): Rational {
  pow10(toAsset.decimals);
  return mul(amountToRational(a), rate);
}

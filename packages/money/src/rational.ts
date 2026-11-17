/** Exact rational number. Always reduced, den > 0, zero is 0/1. */
export interface Rational {
  readonly num: bigint;
  readonly den: bigint;
}

const abs = (x: bigint): bigint => (x < 0n ? -x : x);

function gcd(a: bigint, b: bigint): bigint {
  a = abs(a);
  b = abs(b);
  while (b !== 0n) {
    [a, b] = [b, a % b];
  }
  return a;
}

export function rational(num: bigint, den: bigint = 1n): Rational {
  if (den === 0n) throw new RangeError("Denominator must not be zero");
  if (num === 0n) return { num: 0n, den: 1n };
  const sign = den < 0n ? -1n : 1n;
  const g = gcd(num, den);
  return { num: (sign * num) / g, den: (sign * den) / g };
}

export const ZERO: Rational = rational(0n);
export const ONE: Rational = rational(1n);

export const add = (a: Rational, b: Rational): Rational =>
  rational(a.num * b.den + b.num * a.den, a.den * b.den);

export const sub = (a: Rational, b: Rational): Rational =>
  rational(a.num * b.den - b.num * a.den, a.den * b.den);

export const mul = (a: Rational, b: Rational): Rational => rational(a.num * b.num, a.den * b.den);

export function div(a: Rational, b: Rational): Rational {
  if (b.num === 0n) throw new RangeError("Division by zero");
  return rational(a.num * b.den, a.den * b.num);
}

export const negate = (a: Rational): Rational => rational(-a.num, a.den);

/** Returns -1, 0 or 1. */
export function compare(a: Rational, b: Rational): -1 | 0 | 1 {
  const l = a.num * b.den;
  const r = b.num * a.den;
  return l < r ? -1 : l > r ? 1 : 0;
}

export const equals = (a: Rational, b: Rational): boolean => compare(a, b) === 0;

export const isZero = (a: Rational): boolean => a.num === 0n;

export const sum = (values: readonly Rational[]): Rational => values.reduce(add, ZERO);

/** 10^scale as bigint; scale must be a non-negative safe integer. */
export function pow10(scale: number): bigint {
  if (!Number.isSafeInteger(scale) || scale < 0) {
    throw new RangeError(`Scale must be a non-negative integer, got ${String(scale)}`);
  }
  return 10n ** BigInt(scale);
}

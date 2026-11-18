import { type Rational, parseDecimal, pow10, rational } from "@levyrail/money";
import { z } from "zod";

/**
 * Numbers on the wire are never JSON numbers.
 *
 * ExactDecimal: an exact rational as a string. Canonical form is the shortest plain decimal
 * when the value has a finite decimal expansion ("0.0046", "-12", "0"), otherwise a reduced
 * fraction "num/den" with den > 1 ("46/123"). Signed or hashed objects carry the canonical form.
 */
const DECIMAL_RE = /^[+-]?\d+(?:\.\d+)?$/;
const FRACTION_RE = /^([+-]?\d+)\/(\d+)$/;
const CANONICAL_RE = /^(?:-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?|-?[1-9]\d*\/[1-9]\d*)$/;

/** Parses any valid ExactDecimal spelling ("1.50", "+3", "6/4"). Throws on anything else. */
export function decodeExact(s: string): Rational {
  if (DECIMAL_RE.test(s)) return parseDecimal(s);
  const m = FRACTION_RE.exec(s);
  if (m?.[1] === undefined || m[2] === undefined) {
    throw new SyntaxError(`Not an exact decimal: ${JSON.stringify(s)}`);
  }
  const den = BigInt(m[2]);
  if (den === 0n) throw new RangeError(`Zero denominator: ${JSON.stringify(s)}`);
  return rational(BigInt(m[1]), den);
}

/** Canonical ExactDecimal of a rational. */
export function encodeExact(r: Rational): string {
  const { num, den } = rational(r.num, r.den);
  let d = den;
  let twos = 0;
  let fives = 0;
  while (d % 2n === 0n) {
    d /= 2n;
    twos++;
  }
  while (d % 5n === 0n) {
    d /= 5n;
    fives++;
  }
  if (d !== 1n) return `${num.toString()}/${den.toString()}`;
  const scale = Math.max(twos, fives);
  if (scale === 0) return num.toString();
  const units = (num * pow10(scale)) / den;
  const neg = units < 0n;
  const digits = (neg ? -units : units).toString().padStart(scale + 1, "0");
  const frac = digits.slice(-scale).replace(/0+$/, "");
  const int = digits.slice(0, -scale);
  return `${neg ? "-" : ""}${int}${frac === "" ? "" : `.${frac}`}`;
}

export const isCanonicalExact = (s: string): boolean => {
  if (!CANONICAL_RE.test(s)) return false;
  try {
    return encodeExact(decodeExact(s)) === s;
  } catch {
    return false;
  }
};

/** Any valid spelling (inputs). */
export const ExactDecimal = z
  .string()
  .regex(
    /^[+-]?\d+(?:\.\d+|\/\d+)?$/,
    'must be an exact decimal string ("0.0046" or "46/123"), never a JSON number',
  )
  .refine(
    (s) => {
      try {
        decodeExact(s);
        return true;
      } catch {
        return false;
      }
    },
    { message: "denominator must not be zero" },
  );

/** Canonical spelling only: required in anything that is signed or hashed. */
export const CanonicalExactDecimal = z
  .string()
  .regex(CANONICAL_RE, 'must be a canonical exact decimal ("0.0046", "46/123")')
  .refine(isCanonicalExact, { message: "must be in lowest terms / shortest decimal form" });

/**
 * CAIP-19 asset type, shape only (no registry lookup):
 * `<namespace>:<reference>/<asset_namespace>:<asset_reference>`, e.g.
 * `eip155:8453/erc20:0x8335…` or, for fiat, `swift:0/iso4217:EUR`.
 */
export const CAIP19_RE =
  /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}\/[-a-z0-9]{3,8}:[-.%a-zA-Z0-9]{1,128}$/;
/** CAIP-10 account id: `<namespace>:<reference>:<address>`. */
export const CAIP10_RE = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}:[-.%a-zA-Z0-9]{1,128}$/;
/** CAIP-2 chain id. */
export const CAIP2_RE = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;

export const AssetId = z.string().regex(CAIP19_RE, "must be a CAIP-19 asset id");
export const AccountId = z.string().regex(CAIP10_RE, "must be a CAIP-10 account id");
export const ChainId = z.string().regex(CAIP2_RE, "must be a CAIP-2 chain id");

/** Non-negative integer in the asset's smallest unit, as a string. */
export const AtomicValue = z
  .string()
  .regex(/^(0|[1-9]\d{0,77})$/, "must be a non-negative integer string (smallest unit)");

/** Decimal places of the smallest unit (a count, not money). */
export const Decimals = z.number().int().min(0).max(36);

export const AtomicAmount = z
  .object({ value: AtomicValue, asset: AssetId, decimals: Decimals })
  .strict();
export type AtomicAmount = z.infer<typeof AtomicAmount>;

/** Exact major-unit decimal for display only (24600 at 6 decimals -> "0.0246"). */
export function toDisplay(a: { readonly value: string; readonly decimals: number }): string {
  const v = AtomicValue.parse(a.value);
  return encodeExact(rational(BigInt(v), pow10(Decimals.parse(a.decimals))));
}

/** Major-unit exact value of an atomic amount. */
export const atomicToRational = (a: {
  readonly value: string;
  readonly decimals: number;
}): Rational => rational(BigInt(AtomicValue.parse(a.value)), pow10(Decimals.parse(a.decimals)));

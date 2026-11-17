import { type Rational, pow10, rational } from "./rational.js";

const DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;

/** Parses a plain decimal string ("-12.3400") exactly. Never goes through `number`. */
export function parseDecimal(input: string): Rational {
  const m = DECIMAL_RE.exec(input);
  if (m === null) throw new SyntaxError(`Invalid decimal string: ${JSON.stringify(input)}`);
  const [, sign = "", intPart = "", fracPart = ""] = m;
  const num = BigInt(intPart + fracPart) * (sign === "-" ? -1n : 1n);
  return rational(num, 10n ** BigInt(fracPart.length));
}

/** Exact decimal string with exactly `scale` fraction digits; throws if not representable. */
export function toDecimalString(r: Rational, scale: number): string {
  const factor = pow10(scale);
  const scaled = r.num * factor;
  if (scaled % r.den !== 0n) {
    throw new RangeError(`${r.num}/${r.den} is not exactly representable with ${scale} decimals`);
  }
  const units = scaled / r.den;
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, "0");
  const intPart = digits.slice(0, digits.length - scale);
  const fracPart = digits.slice(digits.length - scale);
  return (negative ? "-" : "") + intPart + (scale > 0 ? "." + fracPart : "");
}

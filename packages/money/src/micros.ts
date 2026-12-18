const MICROS_RE = /^(\d+)(?:\.(\d{1,6}))?$/;

/** Longest string `parseMicrosStrict` looks at: a cheap guard before the pattern runs. */
export const MICROS_STRICT_MAX_LENGTH = 25;

/** The largest micro amount that still fits an int64 (9223372036854.775807). */
const INT64_MAX = 9_223_372_036_854_775_807n;

/**
 * Reads a provider's decimal amount string ("10", "10.49", "10.000000") as micro-units.
 *
 * Strict on purpose, for read-back verification: ASCII digits, an optional `.` and 1 to 6 fraction
 * digits, at most 25 characters. No sign, exponent, space, separator or leading/trailing `.`.
 * Anything else, and any non-string, gives `null` (the caller answers `unknown` / `malformed`).
 * A value above the int64 range is refused too, so a caller can store or compare the result as an
 * int64. It never rounds and never goes through `number` (hard rule 1): more than 6 fraction digits
 * is refused, not truncated.
 */
export function parseMicrosStrict(input: unknown): bigint | null {
  if (typeof input !== "string" || input.length > MICROS_STRICT_MAX_LENGTH) return null;
  const m = MICROS_RE.exec(input);
  if (m === null) return null;
  const [, intPart = "", fracPart = ""] = m;
  const micros = BigInt(intPart + fracPart.padEnd(6, "0"));
  return micros > INT64_MAX ? null : micros;
}

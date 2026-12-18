const MICROS_RE = /^(\d+)(?:\.(\d{1,6}))?$/;

/** Longest string `parseMicrosStrict` accepts (a 19-digit int64 plus a point and 6 digits fits). */
export const MICROS_STRICT_MAX_LENGTH = 25;

/**
 * Reads a provider's decimal amount string ("10", "10.49", "10.000000") as micro-units.
 *
 * Strict on purpose, for read-back verification: ASCII digits, an optional `.` and 1 to 6 fraction
 * digits, at most 25 characters. No sign, exponent, space, separator or leading/trailing `.`.
 * Anything else, and any non-string, gives `null` (the caller answers `unknown` / `malformed`).
 * It never rounds and never goes through `number` (hard rule 1): more than 6 fraction digits is
 * refused, not truncated.
 */
export function parseMicrosStrict(input: unknown): bigint | null {
  if (typeof input !== "string" || input.length > MICROS_STRICT_MAX_LENGTH) return null;
  const m = MICROS_RE.exec(input);
  if (m === null) return null;
  const [, intPart = "", fracPart = ""] = m;
  return BigInt(intPart + fracPart.padEnd(6, "0"));
}

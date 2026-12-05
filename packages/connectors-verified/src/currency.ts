// Minor-unit exponents of the currencies the connectors accept: a closed table (spec §2). A
// currency that is not here is refused (`invalid_currency`), never guessed.
const EXPONENT: Readonly<Record<string, number>> = {
  AUD: 2, BRL: 2, CAD: 2, CHF: 2, CZK: 2, DKK: 2, EUR: 2, GBP: 2, HKD: 2, HUF: 2, INR: 2,
  MXN: 2, NOK: 2, NZD: 2, PLN: 2, RON: 2, SEK: 2, SGD: 2, USD: 2,
  JPY: 0, KRW: 0,
}; // prettier-ignore

export const isKnownCurrency = (c: unknown): c is string =>
  typeof c === "string" && Object.hasOwn(EXPONENT, c);

/**
 * Micro-units (1e-6, an integer string) to the provider's minor unit, exactly: a whole minor unit
 * or `null`, never rounded (hard rule 1). Positive only.
 */
export function microsToMinor(micros: unknown, currency: string): string | null {
  if (typeof micros !== "string" || !/^[1-9][0-9]{0,18}$/.test(micros)) return null;
  const exponent = EXPONENT[currency];
  if (exponent === undefined) return null;
  const unit = 10n ** BigInt(6 - exponent);
  const n = BigInt(micros);
  if (n > 9_223_372_036_854_775_807n || n % unit !== 0n) return null;
  return (n / unit).toString();
}

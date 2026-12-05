// Exact display of a money value that arrives as an integer string of micro-units (1e-6): no
// `number`, no rounding (hard rule 1). At least two decimals, trailing zeros beyond that trimmed.
const MICROS = /^(0|[1-9][0-9]{0,24})$/;
const CURRENCY = /^[A-Z]{3}$/;

export function formatMicros(micros: unknown, currency: unknown): string | null {
  if (typeof micros !== "string" || !MICROS.test(micros)) return null;
  if (typeof currency !== "string" || !CURRENCY.test(currency)) return null;
  const n = BigInt(micros);
  const whole = (n / 1_000_000n).toString();
  let fraction = (n % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  if (fraction.length < 2) fraction = fraction.padEnd(2, "0");
  return `${whole}.${fraction} ${currency}`;
}

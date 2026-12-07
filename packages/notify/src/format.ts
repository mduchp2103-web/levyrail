// Display of a money value that arrives as an integer string of micro-units (1e-6): exact, no
// `number`, no rounding (hard rule 1). At least two decimals.
import { rational, toDecimalString } from "@levyrail/money";

const MICROS = /^(0|[1-9][0-9]{0,24})$/;
const CURRENCY = /^[A-Z]{3}$/;

export function formatMicros(micros: unknown, currency: unknown): string | null {
  if (typeof micros !== "string" || !MICROS.test(micros)) return null;
  if (typeof currency !== "string" || !CURRENCY.test(currency)) return null;
  // exact, by packages/money (hard rule 1); then trailing zeros beyond two decimals are trimmed
  const [whole = "0", fraction = ""] = toDecimalString(
    rational(BigInt(micros), 1_000_000n),
    6,
  ).split(".");
  const trimmed = fraction.replace(/0+$/, "").padEnd(2, "0");
  return `${whole}.${trimmed} ${currency}`;
}

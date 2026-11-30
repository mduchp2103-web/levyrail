/**
 * Money on the screen (hard rule 1). The API sends integer micro-unit strings; they are turned
 * into a decimal string with `@levyrail/money` (bigint, exact) and never pass through `number`.
 * Nothing is rounded here: all six decimals are kept, only trailing zeros beyond two are dropped.
 */
import { rational, toDecimalString } from "@levyrail/money";

// 40 digits is far beyond any amount (the API allows 30); longer text is not an amount.
const MICROS = /^-?[0-9]{1,40}$/;

/** "1500000" → "1.50"; "1" → "0.000001". Null when the text is not an integer of micro-units. */
export function formatMicros(micros: string): string | null {
  if (!MICROS.test(micros)) return null;
  const text = toDecimalString(rational(BigInt(micros), 1_000_000n), 6);
  return text.replace(/0{1,4}$/, "");
}

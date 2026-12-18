/**
 * Money on the screen (hard rule 1). The API sends integer micro-unit strings; they are turned
 * into a decimal string with `@levyrail/money` (bigint, exact) and never pass through `number`.
 * `formatMicros` rounds nothing: all six decimals are kept, only trailing zeros beyond two are
 * dropped. `formatMicrosToCents` rounds to cents, for a KPI card only.
 */
import { rational, roundToScale, toDecimalString } from "@levyrail/money";

// 40 digits is far beyond any amount (the API allows 30); longer text is not an amount.
const MICROS = /^-?[0-9]{1,40}$/;

/** "1500000" → "1.50"; "1" → "0.000001". Null when the text is not an integer of micro-units. */
export function formatMicros(micros: string): string | null {
  if (!MICROS.test(micros)) return null;
  const text = toDecimalString(rational(BigInt(micros), 1_000_000n), 6);
  return text.replace(/0{1,4}$/, "");
}

/**
 * Micro-units to whole cents, for a KPI figure only (hard rule 1: rounding happens in
 * `@levyrail/money`, from the bigint, for display). "up" for a spend, so it is never shown lower
 * than it is; "down" for a limit, so the budget is never shown higher than it is (C12, #1718).
 * Always two decimals, whatever the currency: fine while budgets are in USD or EUR; a 0- or
 * 3-decimal currency would need its own scale. Null when the text is not an integer of micro-units.
 */
export function formatMicrosToCents(micros: string, mode: "up" | "down"): string | null {
  if (!MICROS.test(micros)) return null;
  return toDecimalString(roundToScale(rational(BigInt(micros), 1_000_000n), 2, mode), 2);
}

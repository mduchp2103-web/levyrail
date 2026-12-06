// ADR-009 §2.2: an amount of a token in its smallest unit. It is NOT the cost micro-unit of hard
// rule 1: it never passes through packages/money, is never added to a cost and is never converted
// to a currency. JSON: a decimal string; TypeScript: bigint; PostgreSQL: numeric(78,0).

/** The largest amount: an unsigned 256-bit integer. */
export const ATOMIC_MAX = 2n ** 256n - 1n;

const DECIMAL = /^(0|[1-9][0-9]{0,77})$/;

/** The amount a JSON value states, or null: only a canonical decimal string of 0..2^256-1. */
export function parseAtomicAmount(v: unknown): bigint | null {
  if (typeof v !== "string" || !DECIMAL.test(v)) return null;
  const n = BigInt(v);
  return n > ATOMIC_MAX ? null : n;
}

/**
 * The amount in the asset's own decimals, as an exact string: `1250000` with 6 decimals is
 * `"1.25"`. Nothing is rounded; trailing zeros of the fraction are dropped.
 */
export function formatAtomic(amount: bigint, decimals: number): string {
  if (amount < 0n) throw new RangeError("an atomic amount is not negative");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36)
    throw new RangeError("decimals is an integer from 0 to 36");
  const digits = amount.toString();
  if (decimals === 0) return digits;
  const padded = digits.padStart(decimals + 1, "0");
  const whole = padded.slice(0, -decimals);
  const fraction = padded.slice(-decimals).replace(/0+$/, "");
  return fraction === "" ? whole : `${whole}.${fraction}`;
}

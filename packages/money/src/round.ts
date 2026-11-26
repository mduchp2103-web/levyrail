import { type Rational, pow10, rational } from "./rational.js";

export type RoundingMode = "half_up" | "half_even" | "down" | "up" | "half_down";

/**
 * The ONLY rounding function in Levyrail. Use only where CLAUDE.md rule 1 allows rounding: up
 * when computing a cost cap (LEV-004), and for display. Metered and reconciled costs are never
 * rounded (ADR-004a §7).
 *  - down: toward zero; up: away from zero
 *  - half_up: ties away from zero; half_down: ties toward zero; half_even: ties to even
 */
const MODES: readonly string[] = ["half_up", "half_even", "down", "up", "half_down"];

export function roundToScale(r: Rational, scale: number, mode: RoundingMode): Rational {
  // Modes will come from rule files at runtime: never fall back silently to a default.
  if (!MODES.includes(mode)) throw new RangeError(`Unknown rounding mode: ${mode}`);
  const factor = pow10(scale);
  const n = r.num * factor;
  const d = r.den;
  let floor = n / d;
  if (n % d !== 0n && n < 0n) floor -= 1n;
  const frac = n - floor * d; // 0 <= frac < d
  if (frac === 0n) return rational(floor, factor);

  const positive = n > 0n;
  const twice = 2n * frac;
  let roundUp: boolean; // true → floor + 1
  switch (mode) {
    case "down":
      roundUp = !positive;
      break;
    case "up":
      roundUp = positive;
      break;
    default:
      if (twice !== d) {
        roundUp = twice > d;
      } else if (mode === "half_up") {
        roundUp = positive;
      } else if (mode === "half_down") {
        roundUp = !positive;
      } else {
        roundUp = floor % 2n !== 0n;
      }
  }
  return rational(roundUp ? floor + 1n : floor, factor);
}

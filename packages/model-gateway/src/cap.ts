import { rational, roundToScale } from "@levyrail/money";
import { type PriceVersion, tierFor } from "./prices.js";

const PER_MTOK = 1_000_000n;

/** ceil(n / d) for non-negative bigints, through packages/money (CLAUDE.md rule 1). */
function ceilDiv(n: bigint, d: bigint): bigint {
  const r = roundToScale(rational(n, d), 0, "up");
  return r.num / r.den;
}

/**
 * Upper bound of one generation's cost in micro-units (spec §2):
 * ceil((input × input price + max_tokens × output price) / 1e6), with the prices of the tier for
 * the measured prompt length. When the length is not known (e.g. a reservation made before the
 * content exists), the input is bounded by `maxInputTokens` and priced at the top tier.
 * Rounded up, and only here.
 */
export function costCapMicros(
  prices: PriceVersion,
  inputTokens: number | undefined,
  maxOutputTokens: number,
  maxInputTokens: number,
): bigint {
  const tier = tierFor(prices, inputTokens);
  const input = BigInt(inputTokens ?? maxInputTokens);
  return ceilDiv(
    input * tier.inputMicrosPerMTok + BigInt(maxOutputTokens) * tier.outputMicrosPerMTok,
    PER_MTOK,
  );
}

/** Metered cost from provider usage, same rounding; the tier follows the actual prompt length. */
export function meteredMicros(
  prices: PriceVersion,
  usage: { readonly inputTokens: number; readonly outputTokens: number },
): bigint {
  const tier = tierFor(prices, usage.inputTokens);
  return ceilDiv(
    BigInt(usage.inputTokens) * tier.inputMicrosPerMTok +
      BigInt(usage.outputTokens) * tier.outputMicrosPerMTok,
    PER_MTOK,
  );
}

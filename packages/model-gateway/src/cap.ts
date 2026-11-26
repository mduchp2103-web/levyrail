import { type Rational, rational, roundToScale } from "@levyrail/money";
import {
  type ModelLimits,
  type PriceVersion,
  assertModelLimits,
  pinnedLimits,
  pinnedPrices,
  tierFor,
} from "./prices.js";

const PER_MTOK = 1_000_000n;

/** ceil(n / d) for non-negative bigints, through packages/money (CLAUDE.md rule 1). */
function ceilDiv(n: bigint, d: bigint): bigint {
  const r = roundToScale(rational(n, d), 0, "up");
  return r.num / r.den;
}

const tokens = (n: number, name: string) => {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return BigInt(n);
};

/**
 * Upper bound of one generation's cost in micro-units (spec §2), rounded up and only here:
 * ceil((inputBound × input price + maxOutputTokens × output price) / 1e6), at the tier of
 * `inputBound`. Correct for any request whose billable input is at most `inputBound`: its own
 * tier is never more expensive (prices never fall as the bound grows) and it has no more tokens.
 */
export function costCapMicros(
  prices: PriceVersion,
  inputBound: number,
  maxOutputTokens: number,
): bigint {
  const input = tokens(inputBound, "inputBound");
  const output = tokens(maxOutputTokens, "maxOutputTokens");
  const tier = tierFor(prices, inputBound);
  return ceilDiv(input * tier.inputMicrosPerMTok + output * tier.outputMicrosPerMTok, PER_MTOK);
}

/**
 * The cap the gateway reserves (spec §2, Codex review of #115): the provider's token count is an
 * estimate, so the only supported bound of the billable input is the model's context window
 * (larger input is refused before processing). Output, thinking included, is bounded by
 * `max_tokens`, which must not exceed the model's published maximum. Covers plain text requests
 * only: prompt caching and server tools are not priced here, so the gateway never enables them.
 */
export function reservationCapMicros(
  prices: PriceVersion,
  limits: ModelLimits,
  maxOutputTokens: number,
): bigint {
  // Read the caller's values once, then trust only the pinned ones (independent review of
  // 5a54fb0: a getter could change a value between check and use).
  const snap: ModelLimits = {
    model: limits.model,
    contextWindowTokens: limits.contextWindowTokens,
    maxOutputTokens: limits.maxOutputTokens,
    sourceUrl: limits.sourceUrl,
    checkedAt: limits.checkedAt,
  };
  const { model, contextWindowTokens: window, maxOutputTokens: outMax } = snap;
  const priceId = prices.id;
  assertModelLimits(snap);
  const pinned = pinnedLimits(model);
  const pinnedVersion = pinnedPrices(priceId);
  if (pinned === undefined) throw new Error("no documented limits for this model");
  if (pinnedVersion === undefined) throw new Error("not a pinned price version");
  if (pinnedVersion.model !== model) throw new Error("limits are for another model");
  // Only pinned, documented limits are trusted (Codex review of #131): a caller's limits may
  // never understate the context window or exceed the published output maximum.
  if (window < pinned.contextWindowTokens || outMax > pinned.maxOutputTokens)
    throw new Error("limits disagree with the model's documented limits");
  if (
    !Number.isSafeInteger(maxOutputTokens) ||
    maxOutputTokens <= 0 ||
    maxOutputTokens > pinned.maxOutputTokens
  )
    throw new Error("maxOutputTokens must be positive and within the model's maximum");
  // The cap is computed from the pinned price version and the pinned window only.
  return costCapMicros(pinnedVersion, pinned.contextWindowTokens, maxOutputTokens);
}

/**
 * Metered cost from provider usage, **exact** (CLAUDE.md rule 1: rounding happens only for a
 * cost cap and for display; spec §4.2, ADR-004a §7): an exact rational number of micro-units,
 * never rounded. The tier follows the actual prompt length.
 */
export function meteredMicros(
  prices: PriceVersion,
  usage: { readonly inputTokens: number; readonly outputTokens: number },
): Rational {
  const input = tokens(usage.inputTokens, "inputTokens");
  const output = tokens(usage.outputTokens, "outputTokens");
  const tier = tierFor(prices, usage.inputTokens);
  return rational(input * tier.inputMicrosPerMTok + output * tier.outputMicrosPerMTok, PER_MTOK);
}

/** Freezes an object and everything it holds, so pinned data cannot change at runtime. */
function deepFreeze<T>(o: T): T {
  if (typeof o === "object" && o !== null && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/**
 * Versioned price table (docs/lev-004/spec.md §1.1, ADR-004). Bigint micro-units (1e-6) of the
 * currency per million tokens. One entry per prompt-length tier; the tier's price applies to the
 * whole request. Never edited in place: a price change is a new version.
 */
export interface PriceTier {
  /** Upper bound of the prompt length (input tokens) for this tier, inclusive; null = no bound. */
  readonly maxPromptTokens: number | null;
  readonly inputMicrosPerMTok: bigint;
  readonly outputMicrosPerMTok: bigint;
}

export interface PriceVersion {
  readonly id: string;
  readonly provider: "anthropic";
  readonly model: string;
  readonly currency: "USD";
  /** Ordered by maxPromptTokens ascending; the last tier has no bound. */
  readonly tiers: readonly PriceTier[];
  readonly sourceUrl: string;
  readonly checkedAt: string;
  readonly checkedBy: string;
}

/**
 * Founder-supplied from the published pricing page, checked 2026-11-25 and confirmed by an
 * independent check the same day (Brief 29-A). Re-check the page before inserting the
 * database row in LEV-004b.
 */
export const HAIKU_5_5_V1: PriceVersion = deepFreeze({
  id: "anthropic/claude-haiku-5-5/2026-11-25",
  provider: "anthropic",
  model: "claude-haiku-5-5",
  currency: "USD",
  tiers: [
    { maxPromptTokens: 100_000, inputMicrosPerMTok: 100_000n, outputMicrosPerMTok: 500_000n },
    { maxPromptTokens: null, inputMicrosPerMTok: 500_000n, outputMicrosPerMTok: 2_500_000n },
  ],
  sourceUrl: "https://platform.claude.com/docs/en/about-claude/pricing",
  checkedAt: "2026-11-25",
  checkedBy: "founder",
});

/**
 * The tier for a prompt of `inputTokens`. Unknown length → the most expensive tier (the last),
 * never a cheaper one (spec §2).
 */
export function tierFor(prices: PriceVersion, inputTokens: number | undefined): PriceTier {
  assertPriceVersion(prices);
  const last = prices.tiers[prices.tiers.length - 1];
  if (last === undefined) throw new Error("price version must end with an unbounded tier");
  if (inputTokens === undefined) return last;
  return (
    prices.tiers.find((t) => t.maxPromptTokens === null || inputTokens <= t.maxPromptTokens) ?? last
  );
}

/** Published limits of a model: the only supported upper bound of a request's billable input. */
export interface ModelLimits {
  readonly model: string;
  /** Input above this is refused by the API with a 400 before any processing. */
  readonly contextWindowTokens: number;
  readonly maxOutputTokens: number;
  readonly sourceUrl: string;
  readonly checkedAt: string;
}

/**
 * From the models overview ("1M tokens" context, "128K tokens" max output) and the context-window
 * page ("If the input alone already exceeds the model's context window, the API returns a 400
 * invalid_request_error … on every model"), both read on 2026-11-26.
 */
export const HAIKU_5_5_LIMITS: ModelLimits = deepFreeze({
  model: "claude-haiku-5-5",
  contextWindowTokens: 1_000_000,
  maxOutputTokens: 128_000,
  sourceUrl: "https://platform.claude.com/docs/en/build-with-claude/context-windows",
  checkedAt: "2026-11-26",
});

/**
 * The allowlist: the documented limits of every model the gateway may use, and the price
 * versions it may cap with. Private; read through the lookups below, which return frozen values
 * (independent review of 5a54fb0).
 */
const PINNED_LIMITS = new Map<string, ModelLimits>([[HAIKU_5_5_LIMITS.model, HAIKU_5_5_LIMITS]]);
const PINNED_PRICES = new Map<string, PriceVersion>([[HAIKU_5_5_V1.id, HAIKU_5_5_V1]]);

/** The documented limits of an allowlisted model; undefined for any other name. */
export const pinnedLimits = (model: string): ModelLimits | undefined =>
  Object.hasOwn(Object.fromEntries(PINNED_LIMITS), model) ? PINNED_LIMITS.get(model) : undefined;

/** A pinned price version by id; undefined for any other id. */
export const pinnedPrices = (id: string): PriceVersion | undefined =>
  Object.hasOwn(Object.fromEntries(PINNED_PRICES), id) ? PINNED_PRICES.get(id) : undefined;

/**
 * Refuses a malformed version: named, ISO currency, https source; tiers ascending by bound,
 * bounds positive integers that fit the database column (int4), exactly one unbounded tier (the
 * last), prices that never fall as the bound grows (so the last tier is the most expensive), all
 * non-negative — the shape the price tables enforce in the database (LEV-004b-1a).
 */
export function assertPriceVersion(prices: PriceVersion): void {
  if (prices.id === "" || prices.model === "" || prices.checkedBy === "")
    throw new Error("price version must be named");
  if (!/^[A-Z]{3}$/.test(prices.currency) || !prices.sourceUrl.startsWith("https://"))
    throw new Error("price version needs an ISO currency and an https source");
  const t = prices.tiers;
  const last = t[t.length - 1];
  if (last === undefined || last.maxPromptTokens !== null)
    throw new Error("price version must end with an unbounded tier");
  for (let i = 0; i < t.length; i++) {
    const cur = t[i];
    const prev = t[i - 1];
    if (cur === undefined) continue;
    if (cur.inputMicrosPerMTok < 0n || cur.outputMicrosPerMTok < 0n)
      throw new Error("price version has a negative price");
    const b = cur.maxPromptTokens;
    if (i < t.length - 1 && (b === null || !Number.isSafeInteger(b) || b <= 0 || b > 2_147_483_647))
      throw new Error("only the last tier may be unbounded; bounds are positive int4 integers");
    if (prev !== undefined) {
      if ((prev.maxPromptTokens ?? Infinity) >= (cur.maxPromptTokens ?? Infinity))
        throw new Error("tiers must be ascending by bound");
      if (
        cur.inputMicrosPerMTok < prev.inputMicrosPerMTok ||
        cur.outputMicrosPerMTok < prev.outputMicrosPerMTok
      )
        throw new Error("prices must not fall as the bound grows");
    }
  }
}

/** Refuses limits that could make the cap smaller than a real request: positive safe integers. */
export function assertModelLimits(limits: ModelLimits): void {
  const ok = (n: number) => Number.isSafeInteger(n) && n > 0;
  if (limits.model === "" || !ok(limits.contextWindowTokens) || !ok(limits.maxOutputTokens))
    throw new Error("model limits must name a model and be positive integers");
  if (!limits.sourceUrl.startsWith("https://") || limits.checkedAt === "")
    throw new Error("model limits need an https source and a check date");
}

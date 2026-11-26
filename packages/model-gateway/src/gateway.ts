import { MAX_NONSTREAMING_OUTPUT_TOKENS } from "./anthropic.js";
import { reservationCapMicros } from "./cap.js";
import { type ModelLimits, type PriceVersion, pinnedLimits, pinnedPrices } from "./prices.js";
import type { GenerateRequest, ModelProvider } from "./provider.js";

export interface GatewayConfig {
  readonly model: string;
  readonly prices: PriceVersion;
  readonly limits: ModelLimits;
  /** Prompts whose (estimated) length is above this are refused (spec §2). */
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
}

export type Prepared =
  | {
      readonly ok: true;
      /** The provider's estimate of the prompt length (informative). */
      readonly inputTokens: number;
      /** Input tokens the cap covers: the model's context window. */
      readonly capInputTokens: number;
      readonly maxTokens: number;
      readonly capMicros: bigint;
      readonly priceVersion: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        "model_not_allowed" | "token_count_unavailable" | "input_too_long" | "request_invalid";
    };

/**
 * The model gateway (LEV-004a). `prepare` copies the request, measures it and computes the
 * server cap before any charged call — the budget layer (LEV-004b) reserves that cap. Sending a
 * prepared request (exactly one call, never repeated) follows in LEV-004a-2b2.
 */
export class ModelGateway {
  /** What each issued preparation covers: the exact request and output limit. */
  readonly #issued = new WeakMap<
    object,
    {
      readonly req: GenerateRequest;
      readonly maxTokens: number;
      readonly capMicros: bigint;
      readonly priceVersion: string;
    }
  >();

  /**
   * The configuration, read once and frozen; prices and limits are the pinned objects, never the
   * caller's (independent review of #147 at b2ea4b4: a caller could change its config object, or
   * pass forged price tiers, after the checks).
   */
  readonly #cfg: Readonly<{
    model: string;
    prices: PriceVersion;
    limits: ModelLimits;
    maxInputTokens: number;
    maxOutputTokens: number;
  }>;

  constructor(
    private readonly provider: ModelProvider,
    config: GatewayConfig,
  ) {
    const model = config.model;
    const priceId = config.prices.id;
    const maxInputTokens = config.maxInputTokens;
    const maxOutputTokens = config.maxOutputTokens;
    const prices = pinnedPrices(priceId);
    const limits = pinnedLimits(model);
    if (prices === undefined || limits === undefined || prices.model !== model)
      throw new Error("the price version or limits are for another model");
    if (config.limits.model !== model)
      throw new Error("the price version or limits are for another model");
    if (
      !Number.isSafeInteger(maxInputTokens) ||
      maxInputTokens <= 0 ||
      maxInputTokens > limits.contextWindowTokens
    )
      throw new Error("maxInputTokens must be a positive integer within the context window");
    // Throws when the output limit is not positive or above the model's maximum.
    reservationCapMicros(prices, limits, maxOutputTokens);
    if (maxOutputTokens > MAX_NONSTREAMING_OUTPUT_TOKENS)
      throw new Error("maxOutputTokens must fit a non-streaming call (≤ 21 333)");
    this.#cfg = Object.freeze({ model, prices, limits, maxInputTokens, maxOutputTokens });
  }

  async prepare(model: string, req: GenerateRequest): Promise<Prepared> {
    if (model !== this.#cfg.model) return { ok: false, reason: "model_not_allowed" };
    // One copy, taken before anything asynchronous: the same text is counted, stored and sent,
    // whatever happens to the caller's object meanwhile (Codex, #115). Plain strings only: an
    // array or object could be changed after the copy, or carry unpriced features such as cache
    // control (independent review at b2ea4b4).
    const system: unknown = req.system;
    const prompt: unknown = req.prompt;
    if (typeof system !== "string" || typeof prompt !== "string")
      return { ok: false, reason: "request_invalid" };
    const snapshot: GenerateRequest = Object.freeze({ system, prompt });
    let counted: number;
    try {
      counted = await this.provider.countTokens(model, snapshot);
    } catch {
      return { ok: false, reason: "token_count_unavailable" };
    }
    if (!Number.isSafeInteger(counted) || counted < 0)
      return { ok: false, reason: "token_count_unavailable" };
    if (counted > this.#cfg.maxInputTokens) return { ok: false, reason: "input_too_long" };
    const prepared = Object.freeze({
      ok: true as const,
      inputTokens: counted,
      capInputTokens: this.#cfg.limits.contextWindowTokens,
      maxTokens: this.#cfg.maxOutputTokens,
      capMicros: reservationCapMicros(
        this.#cfg.prices,
        this.#cfg.limits,
        this.#cfg.maxOutputTokens,
      ),
      priceVersion: this.#cfg.prices.id,
    });
    this.#issued.set(prepared, {
      req: snapshot,
      maxTokens: prepared.maxTokens,
      capMicros: prepared.capMicros,
      priceVersion: prepared.priceVersion,
    });
    return prepared;
  }
}

/** Configuration from the environment (CLAUDE.md rule 16); refuses what spec §2 forbids. */
export function loadGatewayConfig(
  env: Readonly<Record<string, string | undefined>>,
  prices: PriceVersion,
  limits: ModelLimits,
): GatewayConfig {
  const int = (name: string, fallback: number) => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    if (!/^[1-9][0-9]*$/.test(raw)) throw new Error(`${name} must be a positive integer`);
    return Number(raw);
  };
  return {
    // "" means unset, as for the integers below.
    model: (env.LEVYRAIL_MODEL_ID ?? "") === "" ? prices.model : (env.LEVYRAIL_MODEL_ID as string),
    prices,
    limits,
    maxInputTokens: int("LEVYRAIL_GEN_MAX_INPUT_TOKENS", 90_000),
    maxOutputTokens: int("LEVYRAIL_GEN_MAX_OUTPUT_TOKENS", 4_000),
  };
}

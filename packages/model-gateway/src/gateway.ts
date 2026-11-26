import { MAX_NONSTREAMING_OUTPUT_TOKENS } from "./anthropic.js";
import type { Rational } from "@levyrail/money";
import { meteredMicros, reservationCapMicros } from "./cap.js";
import { type ModelLimits, type PriceVersion, pinnedLimits, pinnedPrices } from "./prices.js";
import type { GenerateRequest, ModelProvider, ProviderResult } from "./provider.js";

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

export type Generated =
  | (Extract<ProviderResult, { kind: "succeeded" }> & { readonly meteredMicros: Rational })
  | Exclude<ProviderResult, { kind: "succeeded" }>
  /**
   * Decided here, never by the provider (Codex review of #147 at 8d1f121): `not_prepared` — this
   * gateway did not issue it for this request, nothing was sent; `already_sent` — its one call has
   * already started, and this says nothing about that call's outcome. Never a release signal.
   */
  | { readonly kind: "refused"; readonly reason: "not_prepared" | "already_sent" };

/**
 * The model gateway (LEV-004a). `prepare` copies the request, measures it and computes the
 * server cap before any charged call — the budget layer (LEV-004b) reserves that cap, then calls
 * `send`. `send` accepts only an unused preparation of this gateway with that same request and
 * makes exactly one call, never repeated.
 */
export class ModelGateway {
  /** What each issued preparation covers: the exact request and output limit. */
  /** Preparations whose one call has started (in flight, unknown or finished). */
  readonly #sent = new WeakSet<object>();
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

  async send(prepared: Extract<Prepared, { ok: true }>, req: GenerateRequest): Promise<Generated> {
    if (this.#sent.has(prepared)) return { kind: "refused", reason: "already_sent" };
    const issued = this.#issued.get(prepared);
    // Not issued here, or another request/limit than the one capped: refused before any call.
    if (
      issued === undefined ||
      issued.req.system !== req.system ||
      issued.req.prompt !== req.prompt ||
      issued.maxTokens !== prepared.maxTokens ||
      issued.capMicros !== prepared.capMicros ||
      issued.priceVersion !== prepared.priceVersion
    )
      return { kind: "refused", reason: "not_prepared" };
    // One preparation, one call: marked before the call, so a concurrent or later send of it is
    // refused as already_sent whatever happens to this call.
    this.#sent.add(prepared);
    this.#issued.delete(prepared);
    let result: ProviderResult;
    try {
      result = await this.provider.generate(this.#cfg.model, issued.maxTokens, issued.req);
      // A provider answering something that is not a result: the request may have gone out.
      if (typeof result !== "object" || (result as unknown) === null)
        return { kind: "unknown", requestId: null, reason: "provider_error" };
      if (result.kind !== "succeeded") return result;
    } catch {
      // A provider that throws instead of classifying: the request may have gone out.
      return { kind: "unknown", requestId: null, reason: "provider_error" };
    }
    try {
      return { ...result, meteredMicros: meteredMicros(this.#cfg.prices, result.usage) };
    } catch {
      // The call went out and may be billed: never throw it away.
      return { kind: "unknown", requestId: result.requestId, reason: "usage_invalid" };
    }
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

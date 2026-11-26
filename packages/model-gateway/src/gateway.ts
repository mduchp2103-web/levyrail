import { MAX_NONSTREAMING_OUTPUT_TOKENS } from "./anthropic.js";
import { meteredMicros, reservationCapMicros } from "./cap.js";
import type { ModelLimits, PriceVersion } from "./prices.js";

/** The text-generation request the gateway sends (one user prompt, plain text out). */
export interface GenerateRequest {
  readonly system: string;
  readonly prompt: string;
}

export interface ProviderUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** What one provider call can end in (spec §4). */
export type ProviderResult =
  | {
      readonly kind: "succeeded";
      readonly requestId: string | null;
      readonly text: string;
      readonly stopReason: string | null;
      readonly usage: ProviderUsage;
    }
  /** The provider certainly did not process the request (a documented rejection). */
  | {
      readonly kind: "failed";
      readonly requestId: string | null;
      readonly errorClass: string;
      readonly httpStatus: number | null;
    }
  /** It may have been processed (timeout, connection lost, 5xx, 529): never re-called here. */
  | { readonly kind: "unknown"; readonly requestId: string | null; readonly reason: string };

/** The port to the model provider; tests use a fake, production the Anthropic client. */
export interface ModelProvider {
  /** The provider's estimate of the prompt length; throws when it cannot be measured. */
  countTokens(model: string, req: GenerateRequest): Promise<number>;
  /** Exactly one request, no retry. */
  generate(model: string, maxTokens: number, req: GenerateRequest): Promise<ProviderResult>;
}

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
      readonly reason: "model_not_allowed" | "token_count_unavailable" | "input_too_long";
    };

export type Generated =
  | (Extract<ProviderResult, { kind: "succeeded" }> & { readonly meteredMicros: bigint })
  | Exclude<ProviderResult, { kind: "succeeded" }>;

/**
 * The model gateway (LEV-004a). `prepare` copies the request, measures it and computes the
 * server cap before any charged call — the budget layer (LEV-004b) reserves that cap, then calls
 * `send`. `send` accepts only an unused preparation of this gateway with that same request and
 * makes exactly one call, never repeated.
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

  constructor(
    private readonly provider: ModelProvider,
    private readonly config: GatewayConfig,
  ) {
    if (config.prices.model !== config.model || config.limits.model !== config.model)
      throw new Error("the price version or limits are for another model");
    if (
      !Number.isSafeInteger(config.maxInputTokens) ||
      config.maxInputTokens <= 0 ||
      config.maxInputTokens > config.limits.contextWindowTokens
    )
      throw new Error("maxInputTokens must be a positive integer within the context window");
    // Throws when the output limit is not positive or above the model's maximum.
    reservationCapMicros(config.prices, config.limits, config.maxOutputTokens);
    if (config.maxOutputTokens > MAX_NONSTREAMING_OUTPUT_TOKENS)
      throw new Error("maxOutputTokens must fit a non-streaming call (≤ 21 333)");
  }

  async prepare(model: string, req: GenerateRequest): Promise<Prepared> {
    if (model !== this.config.model) return { ok: false, reason: "model_not_allowed" };
    // One copy, taken before anything asynchronous: the same text is counted, stored and sent,
    // whatever happens to the caller's object meanwhile (Codex, #115).
    const snapshot: GenerateRequest = { system: req.system, prompt: req.prompt };
    let counted: number;
    try {
      counted = await this.provider.countTokens(model, snapshot);
    } catch {
      return { ok: false, reason: "token_count_unavailable" };
    }
    if (!Number.isSafeInteger(counted) || counted < 0)
      return { ok: false, reason: "token_count_unavailable" };
    if (counted > this.config.maxInputTokens) return { ok: false, reason: "input_too_long" };
    const prepared = Object.freeze({
      ok: true as const,
      inputTokens: counted,
      capInputTokens: this.config.limits.contextWindowTokens,
      maxTokens: this.config.maxOutputTokens,
      capMicros: reservationCapMicros(
        this.config.prices,
        this.config.limits,
        this.config.maxOutputTokens,
      ),
      priceVersion: this.config.prices.id,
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
    const issued = this.#issued.get(prepared);
    // Not issued here, already used, or another request/limit than the one capped: refused
    // before any call, so nothing was processed.
    if (
      issued === undefined ||
      issued.req.system !== req.system ||
      issued.req.prompt !== req.prompt ||
      issued.maxTokens !== prepared.maxTokens ||
      issued.capMicros !== prepared.capMicros ||
      issued.priceVersion !== prepared.priceVersion
    )
      return {
        kind: "failed",
        requestId: null,
        errorClass: "request_not_prepared",
        httpStatus: null,
      };
    this.#issued.delete(prepared); // one preparation, one call
    let result: ProviderResult;
    try {
      result = await this.provider.generate(this.config.model, issued.maxTokens, issued.req);
    } catch {
      // A provider that throws instead of classifying: the request may have gone out.
      return { kind: "unknown", requestId: null, reason: "provider_error" };
    }
    if (result.kind !== "succeeded") return result;
    try {
      return { ...result, meteredMicros: meteredMicros(this.config.prices, result.usage) };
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
    model: env.LEVYRAIL_MODEL_ID ?? prices.model,
    prices,
    limits,
    maxInputTokens: int("LEVYRAIL_GEN_MAX_INPUT_TOKENS", 90_000),
    maxOutputTokens: int("LEVYRAIL_GEN_MAX_OUTPUT_TOKENS", 4_000),
  };
}

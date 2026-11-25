import { costCapMicros, meteredMicros } from "./cap.js";
import type { PriceVersion } from "./prices.js";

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
  /** The provider certainly did not process the request (rejected, rate-limited, overloaded). */
  | {
      readonly kind: "failed";
      readonly requestId: string | null;
      readonly errorClass: string;
      readonly httpStatus: number | null;
    }
  /** It may have been processed (timeout, connection lost, other 5xx): never re-called here. */
  | { readonly kind: "unknown"; readonly requestId: string | null; readonly reason: string };

/** The port to the model provider; tests use a fake, production the Anthropic client. */
export interface ModelProvider {
  /** Exact prompt length in input tokens; throws when it cannot be measured. */
  countTokens(model: string, req: GenerateRequest): Promise<number>;
  /** Exactly one request, no retry. */
  generate(model: string, maxTokens: number, req: GenerateRequest): Promise<ProviderResult>;
}

export interface GatewayConfig {
  readonly model: string;
  readonly prices: PriceVersion;
  /** Below 100 000 so every allowed prompt is in the lower price tier (spec §2). */
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
}

export type Prepared =
  | {
      readonly ok: true;
      readonly inputTokens: number;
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
 * The model gateway (LEV-004a). `prepare` measures the prompt and computes the server cap before
 * any charged call — the budget layer (LEV-004b) reserves that cap, then calls `send`. Hard cap:
 * no reliable cap → refused, nothing sent. `send` makes one call and never repeats it.
 */
export class ModelGateway {
  constructor(
    private readonly provider: ModelProvider,
    private readonly config: GatewayConfig,
  ) {
    if (config.prices.model !== config.model)
      throw new Error("the price version is for another model");
    if (!Number.isSafeInteger(config.maxInputTokens) || config.maxInputTokens <= 0)
      throw new Error("maxInputTokens must be a positive integer");
    if (!Number.isSafeInteger(config.maxOutputTokens) || config.maxOutputTokens <= 0)
      throw new Error("maxOutputTokens must be a positive integer");
  }

  async prepare(model: string, req: GenerateRequest): Promise<Prepared> {
    if (model !== this.config.model) return { ok: false, reason: "model_not_allowed" };
    let inputTokens: number;
    try {
      inputTokens = await this.provider.countTokens(model, req);
    } catch {
      return { ok: false, reason: "token_count_unavailable" };
    }
    if (!Number.isSafeInteger(inputTokens) || inputTokens < 0)
      return { ok: false, reason: "token_count_unavailable" };
    if (inputTokens > this.config.maxInputTokens) return { ok: false, reason: "input_too_long" };
    return {
      ok: true,
      inputTokens,
      maxTokens: this.config.maxOutputTokens,
      capMicros: costCapMicros(
        this.config.prices,
        inputTokens,
        this.config.maxOutputTokens,
        this.config.maxInputTokens,
      ),
      priceVersion: this.config.prices.id,
    };
  }

  async send(prepared: Extract<Prepared, { ok: true }>, req: GenerateRequest): Promise<Generated> {
    let result: ProviderResult;
    try {
      result = await this.provider.generate(this.config.model, prepared.maxTokens, req);
    } catch {
      // A provider that throws instead of classifying: the request may have gone out.
      return { kind: "unknown", requestId: null, reason: "provider_error" };
    }
    if (result.kind !== "succeeded") return result;
    return { ...result, meteredMicros: meteredMicros(this.config.prices, result.usage) };
  }
}

/** Configuration from the environment (CLAUDE.md rule 16); refuses what spec §2 forbids. */
export function loadGatewayConfig(
  env: Readonly<Record<string, string | undefined>>,
  prices: PriceVersion,
): GatewayConfig {
  const int = (name: string, fallback: number) => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    if (!/^[1-9][0-9]*$/.test(raw)) throw new Error(`${name} must be a positive integer`);
    return Number(raw);
  };
  const model = env.LEVYRAIL_MODEL_ID ?? prices.model;
  const maxInputTokens = int("LEVYRAIL_GEN_MAX_INPUT_TOKENS", 90_000);
  const lowTier = prices.tiers[0]?.maxPromptTokens;
  if (lowTier !== null && lowTier !== undefined && maxInputTokens >= lowTier)
    throw new Error(`LEVYRAIL_GEN_MAX_INPUT_TOKENS must stay below ${String(lowTier)}`);
  return {
    model,
    prices,
    maxInputTokens,
    maxOutputTokens: int("LEVYRAIL_GEN_MAX_OUTPUT_TOKENS", 4_000),
  };
}

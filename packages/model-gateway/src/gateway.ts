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
      /** Input tokens reserved for: an upper bound of the billable input (see `prepare`). */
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
  /**
   * What each issued preparation measured: the exact request and output limit it was capped
   * for. `send` accepts only an unused preparation of this gateway with that same request, so the
   * reserved cap always covers the call that goes out (Codex review of #115).
   */
  readonly #issued = new WeakMap<
    object,
    { readonly req: GenerateRequest; readonly maxTokens: number }
  >();

  constructor(
    private readonly provider: ModelProvider,
    private readonly config: GatewayConfig,
  ) {
    if (config.prices.model !== config.model)
      throw new Error("the price version is for another model");
    if (!Number.isSafeInteger(config.maxInputTokens) || config.maxInputTokens <= 0)
      throw new Error("maxInputTokens must be a positive integer");
    assertBelowLowTier(config.prices, config.maxInputTokens);
    if (!Number.isSafeInteger(config.maxOutputTokens) || config.maxOutputTokens <= 0)
      throw new Error("maxOutputTokens must be a positive integer");
  }

  async prepare(model: string, req: GenerateRequest): Promise<Prepared> {
    if (model !== this.config.model) return { ok: false, reason: "model_not_allowed" };
    // One copy, taken before anything asynchronous: the same text is bounded, counted, stored
    // and later sent, whatever happens to the caller's object meanwhile (Codex, #115).
    const snapshot: GenerateRequest = { system: req.system, prompt: req.prompt };
    let counted: number;
    try {
      counted = await this.provider.countTokens(model, snapshot);
    } catch {
      return { ok: false, reason: "token_count_unavailable" };
    }
    if (!Number.isSafeInteger(counted) || counted < 0)
      return { ok: false, reason: "token_count_unavailable" };
    // The provider's count is an estimate, so the reservation uses an upper bound that does not
    // depend on it: every token consumes at least one byte of the UTF-8 text, plus a fixed
    // allowance for the message framing. The larger of the two is reserved, the limit applies to
    // it, and the tier follows it, so an underestimated count can never pick the cheaper tier.
    const inputTokens = Math.max(counted, inputUpperBound(snapshot));
    if (inputTokens > this.config.maxInputTokens) return { ok: false, reason: "input_too_long" };
    const prepared = {
      ok: true as const,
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
    this.#issued.set(prepared, {
      req: snapshot,
      maxTokens: this.config.maxOutputTokens,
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
      issued.maxTokens !== prepared.maxTokens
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
  assertBelowLowTier(prices, maxInputTokens, "LEVYRAIL_GEN_MAX_INPUT_TOKENS");
  return {
    model,
    prices,
    maxInputTokens,
    maxOutputTokens: int("LEVYRAIL_GEN_MAX_OUTPUT_TOKENS", 4_000),
  };
}

/**
 * The input limit must stay below the first price tier's boundary, so every allowed prompt is
 * priced at the lower tier (spec §2). Checked by the constructor and the loader alike.
 */
function assertBelowLowTier(prices: PriceVersion, maxInputTokens: number, name = "maxInputTokens") {
  const lowTier = prices.tiers[0]?.maxPromptTokens;
  if (lowTier !== null && lowTier !== undefined && maxInputTokens >= lowTier)
    throw new Error(`${name} must stay below ${String(lowTier)}`);
}

/** Tokens allowed for the message framing around system and prompt (roles, separators). */
export const FRAMING_TOKENS = 256;

/**
 * Upper bound of the billable input tokens of a text-only request: UTF-8 bytes of system and
 * prompt (a token covers at least one byte) plus `FRAMING_TOKENS`. Independent of the
 * provider's estimate.
 */
export function inputUpperBound(req: GenerateRequest): number {
  return (
    Buffer.byteLength(req.system, "utf8") + Buffer.byteLength(req.prompt, "utf8") + FRAMING_TOKENS
  );
}

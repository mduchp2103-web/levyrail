// LEV-004a-2: the provider port shared by the Anthropic client and the gateway (spec §1, §4).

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

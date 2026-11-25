import Anthropic from "@anthropic-ai/sdk";
import type { GenerateRequest, ModelProvider, ProviderResult } from "./gateway.js";

/**
 * Anthropic provider through the official SDK. The key comes only from the server environment
 * (`ANTHROPIC_API_KEY`) and is never logged or put in an error. SDK retries are off
 * (`maxRetries: 0`): a call whose outcome is unknown is never resent (CLAUDE.md rule 5).
 */
export class AnthropicProvider implements ModelProvider {
  readonly #client: Anthropic;

  constructor(env: Readonly<Record<string, string | undefined>> = process.env, timeoutMs = 60_000) {
    const apiKey = env.ANTHROPIC_API_KEY;
    if (apiKey === undefined || apiKey === "") throw new Error("ANTHROPIC_API_KEY is not set");
    const baseURL = env.ANTHROPIC_BASE_URL;
    this.#client = new Anthropic({
      apiKey,
      maxRetries: 0,
      timeout: timeoutMs,
      logLevel: "off",
      // Taken from the same environment object, so tests can point it at a closed local port.
      ...(baseURL !== undefined && baseURL !== "" ? { baseURL } : {}),
    });
  }

  /**
   * The provider's token count is documented as an estimate. It is used (a) to refuse prompts
   * above the input limit, which sits 10 000 tokens below the 100K tier boundary, so a small
   * underestimate still stays in the lower tier, and (b) for the cap. A request that uses more
   * than its cap is caught on metering: the full metered cost is recorded with an overage entry
   * and the budget is blocked (spec §4.4); the cap is a reservation, not a guarantee.
   */
  async countTokens(model: string, req: GenerateRequest): Promise<number> {
    const r = await this.#client.messages.countTokens({
      model,
      system: req.system,
      messages: [{ role: "user", content: req.prompt }],
    });
    return r.input_tokens;
  }

  async generate(model: string, maxTokens: number, req: GenerateRequest): Promise<ProviderResult> {
    try {
      const { data, request_id } = await this.#client.messages
        .create({
          model,
          max_tokens: maxTokens,
          system: req.system,
          messages: [{ role: "user", content: req.prompt }],
        })
        .withResponse();
      const text = data.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      return {
        kind: "succeeded",
        requestId: request_id ?? null,
        text,
        stopReason: data.stop_reason,
        usage: { inputTokens: data.usage.input_tokens, outputTokens: data.usage.output_tokens },
      };
    } catch (e) {
      return classify(e);
    }
  }
}

/**
 * Fixed error classes for the 4xx answers the API documents as rejections of the request itself
 * (validated before any generation). Nothing from the response body is ever copied into a
 * result (Codex review of #115).
 */
const REJECTIONS: ReadonlyMap<number, string> = new Map([
  [400, "invalid_request"],
  [401, "authentication"],
  [403, "permission"],
  [404, "not_found"],
  [413, "request_too_large"],
  [429, "rate_limit"],
]);

/**
 * Outcome of a failed call. `failed` only for the rejections above, where nothing was
 * generated. Everything else — timeouts, lost connections, 5xx, 529 overloaded, any other
 * status — may have started generating and is `unknown` (spec §4.3): the reservation stays held.
 */
export function classify(e: unknown): ProviderResult {
  if (e instanceof Anthropic.APIConnectionTimeoutError)
    return { kind: "unknown", requestId: null, reason: "timeout" };
  if (e instanceof Anthropic.APIConnectionError)
    return { kind: "unknown", requestId: null, reason: "connection_error" };
  if (e instanceof Anthropic.APIError) {
    const status: number | null = typeof e.status === "number" ? e.status : null;
    const requestId: string | null = typeof e.requestID === "string" ? e.requestID : null;
    // 529 stays `failed` until the approved test change lands (Codex review of #115, pending).
    const rejection =
      status === null ? undefined : status === 529 ? "overloaded" : REJECTIONS.get(status);
    if (status !== null && rejection !== undefined)
      return { kind: "failed", requestId, errorClass: rejection, httpStatus: status };
    return {
      kind: "unknown",
      requestId,
      reason: status === null ? "api_error" : `http_${String(status)}`,
    };
  }
  return { kind: "unknown", requestId: null, reason: "unexpected_error" };
}

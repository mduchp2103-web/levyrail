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
 * Outcome of a failed call. `failed` only where the API guarantees nothing was processed:
 * a 4xx rejection (bad request, auth, permission, not found, too large, rate limit) or 529
 * overloaded. Timeouts, lost connections and other 5xx are `unknown` (spec §4.3).
 */
export function classify(e: unknown): ProviderResult {
  if (e instanceof Anthropic.APIConnectionTimeoutError)
    return { kind: "unknown", requestId: null, reason: "timeout" };
  if (e instanceof Anthropic.APIConnectionError)
    return { kind: "unknown", requestId: null, reason: "connection_error" };
  if (e instanceof Anthropic.APIError) {
    const status: number | null = typeof e.status === "number" ? e.status : null;
    const requestId: string | null = typeof e.requestID === "string" ? e.requestID : null;
    const type: string | null = typeof e.type === "string" ? e.type : null;
    // 408/409 are not clear "never processed" answers: kept as unknown.
    if (
      status !== null &&
      ((status >= 400 && status < 500 && status !== 408 && status !== 409) || status === 529)
    )
      return {
        kind: "failed",
        requestId,
        errorClass: type ?? `http_${String(status)}`,
        httpStatus: status,
      };
    return {
      kind: "unknown",
      requestId,
      reason: status === null ? "api_error" : `http_${String(status)}`,
    };
  }
  return { kind: "unknown", requestId: null, reason: "unexpected_error" };
}

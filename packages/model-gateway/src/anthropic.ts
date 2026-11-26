import Anthropic from "@anthropic-ai/sdk";
import type { GenerateRequest, ModelProvider, ProviderResult } from "./provider.js";

/** Largest response body read from the API (bytes). */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** The SDK's own estimate of non-streaming generation time: 60 min per 128 000 output tokens. */
const MS_PER_OUTPUT_TOKEN = (60 * 60 * 1000) / 128_000;
/** Above this, the SDK requires streaming (10 minutes); the gateway refuses such limits. */
export const MAX_NONSTREAMING_OUTPUT_TOKENS = 21_333;

/** The deadline of one generation, covering headers and body: max(60 s, expected time + 30 s). */
export const generationDeadlineMs = (maxTokens: number) =>
  Math.max(60_000, Math.ceil(maxTokens * MS_PER_OUTPUT_TOKEN) + 30_000);

class Unusable extends Error {}

/** Reads the body with a size limit; aborts with the request's signal. */
async function readBody(res: Response): Promise<string> {
  if (res.body === null) throw new Unusable("no body");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Unusable("too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * fetch for the SDK with the body limit applied to **every** response — generation, token count
 * and errors — before the SDK parses it (Codex review of #146 at f417e76). A larger body errors
 * the stream: the SDK's parse fails, and the call ends as unusable or unknown, never as data.
 */
export function boundedFetch(limit = MAX_BODY_BYTES, base: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const res = await base(input, init);
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (res.body === null) return res;
    if (declared > limit) {
      await res.body.cancel();
      throw new Unusable("too large");
    }
    let bytes = 0;
    const bounded = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          bytes += chunk.byteLength;
          if (bytes > limit) ctl.error(new Unusable("too large"));
          else ctl.enqueue(chunk);
        },
      }),
    );
    return new Response(bounded, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  };
}

const tokenCount = (v: unknown) =>
  Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : null;
const zeroOrAbsent = (v: unknown) => v === undefined || v === null || v === 0;

/**
 * Anthropic provider through the official SDK (LEV-004a; independent review of 2e67323):
 * - the key comes only from the server environment, never logged or put in a result;
 * - no retry (`maxRetries: 0`) and **no redirect** (`redirect: "error"`): one request at most;
 * - every call has one deadline covering headers **and** body (an AbortSignal per request);
 * - `service_tier: "standard_only"`, no tools, no caching, no beta headers, no telemetry: only
 *   the dimensions the price table prices; a response showing any other one is `unknown` —
 *   including a speed other than "standard" or an inference region other than "global", which
 *   a workspace default could apply (Codex review of #146 at f417e76);
 * - every response body is bounded before the SDK parses it (`boundedFetch`);
 * - the request id is read from the headers before the body, so an unusable body keeps it.
 */
export class AnthropicProvider implements ModelProvider {
  readonly #client: Anthropic;
  readonly #deadline: (maxTokens: number) => number;

  constructor(
    env: Readonly<Record<string, string | undefined>> = process.env,
    /** Tests only: a shorter deadline. */
    deadline: (maxTokens: number) => number = generationDeadlineMs,
  ) {
    this.#deadline = deadline;
    const apiKey = env.ANTHROPIC_API_KEY;
    if (apiKey === undefined || apiKey === "") throw new Error("ANTHROPIC_API_KEY is not set");
    // The SDK adds these from process.env on its own; they could enable unpriced features.
    if ((process.env.ANTHROPIC_CUSTOM_HEADERS ?? "") !== "")
      throw new Error("ANTHROPIC_CUSTOM_HEADERS must not be set");
    const baseURL = env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com";
    if (!baseURL.startsWith("https://") && env.LEVYRAIL_ENV !== "development")
      throw new Error("ANTHROPIC_BASE_URL must be https outside development");
    this.#client = new Anthropic({
      apiKey,
      baseURL, // always explicit: the SDK would otherwise read process.env
      maxRetries: 0,
      logLevel: "off",
      openTelemetry: false,
      fetchOptions: { redirect: "error" },
      fetch: boundedFetch(),
    });
  }

  /**
   * The provider documents this count as an estimate: the gateway uses it only to refuse prompts
   * above the configured input limit, never as the bound of the reservation (that is the context
   * window, `reservationCapMicros`).
   */
  async countTokens(model: string, req: GenerateRequest): Promise<number> {
    const r = await this.#client.messages.countTokens(
      { model, system: req.system, messages: [{ role: "user", content: req.prompt }] },
      { signal: AbortSignal.timeout(60_000) },
    );
    return r.input_tokens;
  }

  async generate(model: string, maxTokens: number, req: GenerateRequest): Promise<ProviderResult> {
    const ms = this.#deadline(maxTokens);
    const signal = AbortSignal.timeout(ms);
    let requestId: string | null = null;
    try {
      const res = await this.#client.messages
        .create(
          {
            model,
            max_tokens: maxTokens,
            system: req.system,
            messages: [{ role: "user", content: req.prompt }],
            service_tier: "standard_only",
          },
          { signal, timeout: ms },
        )
        .asResponse();
      requestId = res.headers.get("request-id");
      const data = JSON.parse(await readBody(res)) as {
        content?: { type?: string; text?: string }[];
        stop_reason?: string | null;
        usage?: Record<string, unknown>;
        service_tier?: unknown;
      };
      const u = data.usage ?? {};
      const inputTokens = tokenCount(u.input_tokens);
      const outputTokens = tokenCount(u.output_tokens);
      if (!Array.isArray(data.content) || inputTokens === null || outputTokens === null)
        return { kind: "unknown", requestId, reason: "response_unusable" };
      // Any billed dimension the price table does not price → never a lower metered value.
      const tools = u.server_tool_use as Record<string, unknown> | null | undefined;
      if (
        !zeroOrAbsent(u.cache_creation_input_tokens) ||
        !zeroOrAbsent(u.cache_read_input_tokens) ||
        (tools !== undefined &&
          tools !== null &&
          Object.values(tools).some((v) => !zeroOrAbsent(v))) ||
        (u.service_tier !== undefined &&
          u.service_tier !== null &&
          u.service_tier !== "standard") ||
        (u.speed !== undefined && u.speed !== null && u.speed !== "standard") ||
        (u.inference_geo !== undefined && u.inference_geo !== null && u.inference_geo !== "global")
      )
        return { kind: "unknown", requestId, reason: "unpriced_usage" };
      const text = data.content
        .flatMap((b) => (b.type === "text" && typeof b.text === "string" ? [b.text] : []))
        .join("");
      return {
        kind: "succeeded",
        requestId,
        text,
        stopReason: typeof data.stop_reason === "string" ? data.stop_reason : null,
        usage: { inputTokens, outputTokens },
      };
    } catch (e) {
      if (e instanceof Unusable || e instanceof SyntaxError)
        return { kind: "unknown", requestId, reason: "response_unusable" };
      if (signal.aborted) return { kind: "unknown", requestId, reason: "timeout" };
      const r = classify(e);
      return r.requestId === null && requestId !== null ? { ...r, requestId } : r;
    }
  }
}

/**
 * Fixed error classes for the 4xx answers the API documents as rejections of the request itself
 * (validated before any generation). Nothing from the response body is ever copied into a
 * result (Codex review of #115). The status is the only input: a proxy between us and the API
 * answering one of these would be read as a rejection (there is none in this deployment).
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
 * generated. Everything else — timeouts, lost or refused connections, redirects, 5xx, 529
 * overloaded, any other status — may have started generating and is `unknown` (spec §4.3): the
 * reservation stays held.
 */
export function classify(e: unknown): ProviderResult {
  if (e instanceof Anthropic.APIConnectionTimeoutError)
    return { kind: "unknown", requestId: null, reason: "timeout" };
  if (e instanceof Anthropic.APIConnectionError)
    return { kind: "unknown", requestId: null, reason: "connection_error" };
  if (e instanceof Anthropic.APIError) {
    const status: number | null = typeof e.status === "number" ? e.status : null;
    const requestId: string | null = typeof e.requestID === "string" ? e.requestID : null;
    const rejection = status === null ? undefined : REJECTIONS.get(status);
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

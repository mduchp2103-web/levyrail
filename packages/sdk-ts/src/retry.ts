/**
 * When the SDK may send a request again (docs/api-spec-v1.md §1.8). The rule is the spec's and
 * nothing more: a client may resend any `GET`, and a `POST` that carries an `Idempotency-Key`,
 * after a network error, a timeout or a problem with `retryable: true`. It never resends a request
 * that changes state and has no key, and it never retries sooner than `Retry-After` says.
 */

export type Failure =
  /** No answer: the connection failed or the request timed out. */
  | { readonly kind: "network" }
  /** An `application/problem+json` answer. */
  | {
      readonly kind: "problem";
      readonly retryable: boolean;
      readonly retryAfterSeconds?: number;
    }
  /** An error answer without a problem body: a proxy or a gateway in front of the API. */
  | { readonly kind: "http"; readonly status: number; readonly retryAfterSeconds?: number };

export interface RetryInput {
  readonly method: string;
  /** The request carries an `Idempotency-Key`. */
  readonly hasIdempotencyKey: boolean;
  /** Retries done so far: 0 before the first one. */
  readonly retriesDone: number;
  readonly maxRetries: number;
  /** The longest the SDK waits before one retry. A longer `Retry-After` ends the retrying. */
  readonly maxWaitMs: number;
  readonly failure: Failure;
  /** In [0, 1): the jitter of the exponential back-off. */
  readonly random?: () => number;
}

export type RetryDecision =
  | { readonly retry: true; readonly waitMs: number }
  | {
      readonly retry: false;
      readonly reason:
        "no_retries_left" | "not_safe_to_resend" | "not_retryable" | "retry_after_too_long";
    };

const SAFE_TO_REPEAT = new Set(["GET", "HEAD"]);
/** Gateway answers that carry no problem body but say "try again". */
const TRANSIENT_HTTP = new Set([429, 502, 503, 504]);
const BASE_BACKOFF_MS = 250;

export function decideRetry(input: RetryInput): RetryDecision {
  const { failure, method } = input;
  if (input.retriesDone >= input.maxRetries) return { retry: false, reason: "no_retries_left" };
  // The one rule that protects against doing something twice (hard rule 5).
  if (!SAFE_TO_REPEAT.has(method.toUpperCase()) && !input.hasIdempotencyKey)
    return { retry: false, reason: "not_safe_to_resend" };

  if (failure.kind === "problem" && !failure.retryable)
    return { retry: false, reason: "not_retryable" };
  if (failure.kind === "http" && !TRANSIENT_HTTP.has(failure.status))
    return { retry: false, reason: "not_retryable" };

  const asked = failure.kind === "network" ? undefined : failure.retryAfterSeconds;
  if (asked !== undefined) {
    // Never sooner than the server asked; and not for hours (a daily quota), which is for the caller.
    if (asked * 1000 > input.maxWaitMs) return { retry: false, reason: "retry_after_too_long" };
    return { retry: true, waitMs: asked * 1000 };
  }
  const random = input.random ?? Math.random;
  const exponential = BASE_BACKOFF_MS * 2 ** input.retriesDone;
  const jittered = exponential * (0.5 + random() / 2);
  return { retry: true, waitMs: Math.min(input.maxWaitMs, Math.round(jittered)) };
}

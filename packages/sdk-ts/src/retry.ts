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
      /** `Retry-After` was there and could not be read. */
      readonly retryAfterUnreadable?: boolean;
    }
  /** An error answer without a problem body: a proxy or a gateway in front of the API. */
  | {
      readonly kind: "http";
      readonly status: number;
      readonly retryAfterSeconds?: number;
      readonly retryAfterUnreadable?: boolean;
    };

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
        | "no_retries_left"
        | "not_safe_to_resend"
        | "not_retryable"
        | "retry_after_too_long"
        | "retry_after_unreadable";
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

  // The server asked for a wait this SDK cannot read: retrying sooner than it meant is the one
  // thing it must not do, so the caller decides.
  if (failure.kind !== "network" && failure.retryAfterUnreadable === true)
    return { retry: false, reason: "retry_after_unreadable" };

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

export type RetryAfter =
  /** Seconds to wait (from a number of seconds, or from an HTTP date). */
  | { readonly seconds: number }
  /** The header is there and is neither of the two forms. */
  | { readonly unreadable: true }
  /** There is no header. */
  | undefined;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** The one HTTP-date form a server must send (RFC 9110 section 5.6.7, IMF-fixdate). */
const HTTP_DATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), ([0-9]{2}) ([A-Z][a-z]{2}) ([0-9]{4}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) GMT$/;

/**
 * `Retry-After` is whole seconds (up to nine digits) or an HTTP date in the preferred form (year
 * 1970 or later); a date is worth the whole seconds until it, rounded up, and nothing once it has
 * passed. Anything else is `unreadable`, which ends the retrying (spec section 1.8,
 * `tests/contract/vectors/retry-after.json`).
 */
export function parseRetryAfter(header: string | null, nowMs: number): RetryAfter {
  if (header === null) return undefined;
  // white space in a header value is a space or a tab (RFC 9110 OWS), as in Python, nothing else
  const value = header.replace(/^[ \t]+|[ \t]+$/g, "");
  if (/^[0-9]{1,9}$/.test(value)) return { seconds: Number(value) };
  const m = HTTP_DATE.exec(value);
  const month = m === null ? -1 : MONTHS.indexOf(m[2] as string);
  if (m !== null && month >= 0) {
    const [day, year, hour, minute, second] = [m[1], m[3], m[4], m[5], m[6]].map(Number) as [
      number,
      number,
      number,
      number,
      number,
    ];
    const at = new Date(Date.UTC(year, month, day, hour, minute, second));
    // Date.UTC carries over: 31 February is 3 March, and hour 24 or more is a later day, so the day
    // must come back as it was; a minute or a second of 60 or more carries into the next one.
    if (year >= 1970 && minute <= 59 && second <= 59 && at.getUTCDate() === day)
      return { seconds: Math.max(0, Math.ceil((at.getTime() - nowMs) / 1000)) };
  }
  return { unreadable: true };
}

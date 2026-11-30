/**
 * Errors of the SDK. A caller branches on `code` (docs/api-spec-v1.md §1.7), never on `title` or
 * `detail`, and never on the message: nothing here ever contains the API key.
 */

/** One entry of `errors[]` of a `validation_failed` problem. */
export interface FieldError {
  readonly path: string;
  readonly message: string;
}

/** An answer of the API that is a problem (RFC 9457 `application/problem+json`). */
export class LevyrailError extends Error {
  override readonly name = "LevyrailError";
  /** The problem `code`; an open set, so a code this SDK does not know is still a string. */
  readonly code: string;
  readonly status: number;
  /** The server's word on whether the same request may succeed later (spec §1.8). */
  readonly retryable: boolean;
  readonly title?: string;
  readonly detail?: string;
  readonly remediation?: string;
  readonly errors?: readonly FieldError[];
  /** Seconds the server asked to wait, from `Retry-After`. */
  readonly retryAfterSeconds?: number;
  /** How many times the SDK sent the request (1 when it was not retried). */
  readonly attempts: number;

  constructor(init: {
    status: number;
    code: string;
    retryable: boolean;
    title?: string;
    detail?: string;
    remediation?: string;
    errors?: readonly FieldError[];
    retryAfterSeconds?: number;
    attempts: number;
  }) {
    super(`${init.code} (${String(init.status)})`);
    this.code = init.code;
    this.status = init.status;
    this.retryable = init.retryable;
    this.attempts = init.attempts;
    if (init.title !== undefined) this.title = init.title;
    if (init.detail !== undefined) this.detail = init.detail;
    if (init.remediation !== undefined) this.remediation = init.remediation;
    if (init.errors !== undefined) this.errors = init.errors;
    if (init.retryAfterSeconds !== undefined) this.retryAfterSeconds = init.retryAfterSeconds;
  }
}

/**
 * No answer arrived: the connection failed or the request timed out. For a request that changes
 * state the outcome is **unknown**: the server may have done it. The SDK resends such a request
 * only with the same `Idempotency-Key` (spec §1.8); `outcomeUnknown` says whether this one had no
 * such protection, so the caller must settle it by reading, never by repeating it.
 */
export class LevyrailNetworkError extends Error {
  override readonly name = "LevyrailNetworkError";
  readonly timedOut: boolean;
  /** True for a request that changes state and carried no `Idempotency-Key`. */
  readonly outcomeUnknown: boolean;
  readonly attempts: number;

  constructor(init: { timedOut: boolean; outcomeUnknown: boolean; attempts: number }) {
    super(init.timedOut ? "the request timed out" : "the request could not be sent");
    this.timedOut = init.timedOut;
    this.outcomeUnknown = init.outcomeUnknown;
    this.attempts = init.attempts;
  }
}

/**
 * Errors of the SDK. A caller branches on `code` (docs/api-spec-v1.md §1.7), never on `title` or
 * `detail`, and never on the message: nothing here ever contains the API key.
 */

/** One entry of `errors[]` of a `validation_failed` problem. */
export interface FieldError {
  readonly path: string;
  readonly message: string;
}

/** A `code` the message of an error may name; the same rule as the Python SDK. */
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
/** The API's words for a fault, letters and underscores only: no key, id or customer text has this shape. */
const WORD = /^[a-z]{1,20}(?:_[a-z]{1,20}){0,5}$/;

/**
 * An answer of the API that is a problem (RFC 9457 `application/problem+json`), or an answer the SDK
 * cannot use (`unknown`, `invalid_response`, `unexpected_redirect`), or a list longer than the pages
 * `listAll` may read (`page_limit_reached`).
 */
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
  /** Of a `kill_switch_active`: which switch applies, `global`, `org` or `api_key` (spec §4.6). */
  readonly scope?: string;
  /** Of a `wallet_limit_exceeded`: the limit the payment broke, `per_payment`, `per_day` or `per_month` (spec §4.14). */
  readonly limit?: string;
  /**
   * Of a `wallet_limit_exceeded` for `per_day` or `per_month`: what pending proposals hold of that
   * limit, in atomic units of the asset. A decimal string, never a number: use `BigInt(held)`.
   */
  readonly held?: string;
  /** Of a `not_undoable`: why the action cannot be undone, e.g. `type_has_no_undo` (spec §4.1b). */
  readonly reason?: string;
  /** Seconds the server asked to wait, from `Retry-After`. */
  readonly retryAfterSeconds?: number;
  /** How many times the SDK sent the request (1 when it was not retried). */
  readonly attempts: number;
  /**
   * The request changes state and the answer is not one the API itself gave (a 5xx, a 408 or
   * a 499 with no problem body): the server may have done it. Settle it by reading; resend only a create, with
   * `idempotencyKey`. An answer that is a problem of the API is a refusal, never an unknown.
   */
  readonly outcomeUnknown: boolean;
  /** The `Idempotency-Key` the call carried: resend with this one, never with a new one. */
  readonly idempotencyKey?: string;

  constructor(init: {
    status: number;
    code: string;
    retryable: boolean;
    title?: string;
    detail?: string;
    remediation?: string;
    errors?: readonly FieldError[];
    scope?: string;
    limit?: string;
    held?: string;
    reason?: string;
    retryAfterSeconds?: number;
    attempts: number;
    outcomeUnknown?: boolean;
    idempotencyKey?: string;
    /** The SDK's own words, in place of the message made from `code`: never a text of the server. */
    message?: string;
  }) {
    // named only when it has the shape of a code: a server's text cannot write lines into a log
    // and so is `detail`, which says what is wrong with an `invalid_payload` (never a sentence)
    const why = typeof init.detail === "string" && WORD.test(init.detail) ? `: ${init.detail}` : "";
    super(
      init.message ??
        `${CODE.test(init.code) ? init.code : "invalid_code"}${why} (${String(init.status)})`,
    );
    this.outcomeUnknown = init.outcomeUnknown ?? false;
    if (init.idempotencyKey !== undefined) this.idempotencyKey = init.idempotencyKey;
    this.code = init.code;
    this.status = init.status;
    this.retryable = init.retryable;
    this.attempts = init.attempts;
    if (init.title !== undefined) this.title = init.title;
    if (init.detail !== undefined) this.detail = init.detail;
    if (init.remediation !== undefined) this.remediation = init.remediation;
    if (init.errors !== undefined) this.errors = init.errors;
    if (init.scope !== undefined) this.scope = init.scope;
    if (init.limit !== undefined) this.limit = init.limit;
    if (init.held !== undefined) this.held = init.held;
    if (init.reason !== undefined) this.reason = init.reason;
    if (init.retryAfterSeconds !== undefined) this.retryAfterSeconds = init.retryAfterSeconds;
  }
}

/**
 * No answer arrived: the connection failed or the request timed out. For a request that changes
 * state the outcome is **unknown**: the server may have done it, whatever the number of attempts and
 * whether or not the call carried an `Idempotency-Key`. A key makes a resend safe, so the error
 * hands it back (`idempotencyKey`): resend a create with that key, and settle any other request by
 * reading, never by repeating it (spec section 1.8, hard rule 5).
 */
export class LevyrailNetworkError extends Error {
  override readonly name = "LevyrailNetworkError";
  readonly timedOut: boolean;
  /** True for any request that changes state: it may have been done. A read has nothing to settle. */
  readonly outcomeUnknown: boolean;
  /** The `Idempotency-Key` the call carried, when it carried one. */
  readonly idempotencyKey?: string;
  readonly attempts: number;

  constructor(init: {
    timedOut: boolean;
    outcomeUnknown: boolean;
    attempts: number;
    idempotencyKey?: string;
  }) {
    super(init.timedOut ? "the request timed out" : "the request could not be sent");
    this.timedOut = init.timedOut;
    this.outcomeUnknown = init.outcomeUnknown;
    this.attempts = init.attempts;
    if (init.idempotencyKey !== undefined) this.idempotencyKey = init.idempotencyKey;
  }
}

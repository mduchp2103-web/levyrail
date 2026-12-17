// What one send attempt proves (docs/debut/f2-chat-approval-spec.md §5, hard rule 5). The worker
// records the attempt BEFORE the call, makes it, and hands the outcome to `classifyDelivery`; it
// writes the answer and never decides it. The point of the rule: a send whose fate is not known
// is never sent again.
//
//   sent     the provider says the message exists
//   retry    the provider proves nothing was sent (it refused before processing, or the connection
//            was never made): it may be tried again, later, within the limits of §5
//   unknown  the request may have been processed (a timeout, a cut answer, a server error, an
//            answer that cannot be read): NOT resent; the dashboard says "delivery unknown"
//   failed   the provider refused for a reason that a retry cannot change (a bad chat, a revoked
//            token, a blocked bot)

export type DeliveryProvider = "telegram" | "slack" | "email";
export type DeliveryResult = "sent" | "retry" | "unknown" | "failed";

export type DeliveryAttempt =
  | {
      provider: DeliveryProvider;
      outcome: "response";
      status: number;
      /** The parsed JSON body, or `null` when it was not JSON. */
      body: unknown;
      /** From the `retry_after` of Telegram's answer or Slack's `Retry-After` header. */
      retryAfterSeconds?: number;
    }
  | {
      provider: DeliveryProvider;
      outcome: "network_error";
      /** `connect`: no connection was made (DNS, refused, TLS handshake). `after_connect`: any later
       * failure (timeout, reset, cut answer): the request may have arrived. */
      stage: "connect" | "after_connect";
    };

export interface DeliveryVerdict {
  result: DeliveryResult;
  /** A closed code for the log and the dashboard. */
  reason: string;
  retryAfterSeconds?: number;
  /** What an edit needs later: Telegram `message_id`, Slack `ts`; for e-mail, the provider's
   * message id (1 to 64 printable ASCII characters, the queue's own check). Only when `sent`. */
  messageRef?: string;
}

const obj = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

// Slack answers `ok:false` with a code. These say the request failed on Slack's side and the
// message may or may not exist: unknown. Every other `ok:false` is a refusal of the request.
const SLACK_MAYBE_PROCESSED = new Set([
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
  "accesslimited",
]);

export function classifyDelivery(a: DeliveryAttempt): DeliveryVerdict {
  if (a.outcome === "network_error")
    return a.stage === "connect"
      ? { result: "retry", reason: "not_connected" }
      : { result: "unknown", reason: "no_answer" };

  const retryAfter =
    typeof a.retryAfterSeconds === "number" &&
    Number.isFinite(a.retryAfterSeconds) &&
    a.retryAfterSeconds >= 0
      ? // At most a day: the queue refuses a longer wait, and the row would stay `unknown`.
        { retryAfterSeconds: Math.min(86_400, Math.ceil(a.retryAfterSeconds)) }
      : {};
  if (a.status === 429) return { result: "retry", reason: "rate_limited", ...retryAfter };
  if (a.status >= 500) return { result: "unknown", reason: "server_error" };

  const body = obj(a.body);
  if (a.provider === "email") {
    // The message was accepted only on a 2xx that names it. An answer that cannot be read, or an id
    // the queue would refuse, is `unknown`: the mail may exist, so it is never sent again and the
    // id is never cut (ADR-027 §2.5).
    if (a.status >= 200 && a.status < 300) {
      const id = body?.["id"];
      if (typeof id !== "string") return { result: "unknown", reason: "unreadable_answer" };
      return /^[\x21-\x7e]{1,64}$/.test(id)
        ? { result: "sent", reason: "ok", messageRef: id }
        : { result: "unknown", reason: "bad_reference" };
    }
    // A 4xx says the request was refused before a message was made (a bad address, a bad key, a
    // domain that is not verified): a retry changes nothing. 1xx and 3xx are not an answer.
    // Not 408 (the request timed out: the mail may have been taken) and not 409 (a request with
    // this idempotency key is in progress or was done: the mail may exist): those say nothing
    // about the message, so they are `unknown`.
    if (a.status >= 400 && a.status < 500 && a.status !== 408 && a.status !== 409)
      return { result: "failed", reason: "refused" };
    return { result: "unknown", reason: "unreadable_answer" };
  }
  if (a.provider === "telegram") {
    if (a.status === 200 && body?.["ok"] === true) {
      const id = obj(body["result"])?.["message_id"];
      return typeof id === "number" && Number.isSafeInteger(id)
        ? { result: "sent", reason: "ok", messageRef: String(id) }
        : { result: "unknown", reason: "unreadable_answer" };
    }
    if (a.status >= 400 && a.status < 500 && body?.["ok"] === false)
      return { result: "failed", reason: "refused" };
    return { result: "unknown", reason: "unreadable_answer" };
  }

  // Slack answers 200 with `ok` either way.
  if (a.status === 200 && body !== null && body["ok"] === true) {
    const ts = body["ts"];
    return typeof ts === "string" && /^[0-9]{1,12}\.[0-9]{1,8}$/.test(ts)
      ? { result: "sent", reason: "ok", messageRef: ts }
      : { result: "unknown", reason: "unreadable_answer" };
  }
  if (a.status === 200 && body !== null && body["ok"] === false) {
    const error = body["error"];
    if (error === "ratelimited") return { result: "retry", reason: "rate_limited", ...retryAfter };
    if (typeof error === "string" && SLACK_MAYBE_PROCESSED.has(error))
      return { result: "unknown", reason: "server_error" };
    return { result: "failed", reason: "refused" };
  }
  if (a.status >= 400 && a.status < 500) return { result: "failed", reason: "refused" };
  return { result: "unknown", reason: "unreadable_answer" };
}

import type { EmailSender } from "./email-sender.js";

/** The one address the sender posts to. Not configurable: a key must never go to another host. */
export const RESEND_ENDPOINT = "https://api.resend.com/emails";

/**
 * How long one send may stay in flight. The send runs after the route has answered, so this is
 * not part of a request's budget: it bounds how long a stalled provider holds a socket.
 */
export const RESEND_TIMEOUT_MS = 5_000;

export interface ResendOptions {
  /** `LEVYRAIL_RESEND_API_KEY`: a key with sending access only. Never logged, never in an error. */
  readonly apiKey: string;
  /** `LEVYRAIL_EMAIL_FROM`: an address of the domain verified at Resend. */
  readonly from: string;
  /** Default `RESEND_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

/**
 * A send that did not end in a 2xx. The message is fixed text and a status: never the key, the
 * recipient, the link or the provider's body (which may repeat the recipient).
 */
export class EmailSendError extends Error {
  override readonly name = "EmailSendError";
}

/**
 * What the log may say about a failed send: the fixed text of an `EmailSendError` (a status or
 * "no answer", never the key, the recipient, the link or the provider's body), and `error` for
 * anything else (another sender's error may hold an address). A line that only said "failed"
 * hid the difference between a refused key and a network that never answered (staging, 11/12).
 */
export function emailFailureReason(e: unknown): string {
  return e instanceof EmailSendError ? e.message : "error";
}

/**
 * The real sender (ADR-005 §2.7, §8 item 6): Resend's HTTP API. One POST with a bounded timeout,
 * **never sent again** (hard rule 5): after a timeout or a cut connection nobody knows whether the
 * message left, and a second send would be a second mutating call. The token row is committed
 * before this runs; the user asks for a new link. A redirect is refused: the key goes to
 * `api.resend.com` and nowhere else.
 */
export function resendEmailSender(options: ResendOptions): EmailSender {
  const doFetch = options.fetch ?? fetch;
  return {
    async send(message) {
      let res: Response;
      try {
        res = await doFetch(RESEND_ENDPOINT, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            from: options.from,
            to: [message.to],
            subject: message.subject,
            text: message.text,
          }),
          signal: AbortSignal.timeout(options.timeoutMs ?? RESEND_TIMEOUT_MS),
          redirect: "error",
        });
      } catch {
        // The cause is dropped on purpose: nothing of the request may travel with the error.
        throw new EmailSendError("resend: no answer (network, timeout or redirect)");
      }
      // The body is never read: on success there is nothing to learn, on failure it may repeat
      // the recipient. Cancelled so that the connection is released.
      await res.body?.cancel().catch(() => undefined);
      if (!res.ok) throw new EmailSendError(`resend: answered ${String(res.status)}`);
    },
  };
}

import type { DeliveryAttempt } from "@levyrail/notify";
import type { EmailSend } from "./chat-send.js";

// The weekly report e-mail through Resend (ADR-027 §2.5, hard rule 5). One POST per call, never
// repeated here: what the call proves is told to `classifyDelivery`, which says what may be tried
// again (nothing was made) and what never may (anything after a connection). The same key and the
// same address as the sign-in sender; the key never leaves this file, no log and no error.

/** The one host the key is sent to. A redirect is refused. */
export const RESEND_MAIL_ENDPOINT = "https://api.resend.com/emails";
/** One deadline for the whole call. */
export const RESEND_MAIL_TIMEOUT_MS = 10_000;

export interface ResendMailOptions {
  /** `LEVYRAIL_RESEND_API_KEY`: a key with sending access only. */
  readonly apiKey: string;
  /** `LEVYRAIL_EMAIL_FROM`: an address of the domain verified at Resend. */
  readonly from: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

// Failures that happen before any byte of the request is written: the name does not resolve, the
// connection is refused, the certificate is refused. Anything else (a reset, a timeout, a cut
// answer, a TLS error that is not about the certificate) may have come after the provider took the
// message: under TLS 1.3 an alert or a broken record can follow the request.
const NOT_CONNECTED =
  /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ERR_TLS_(CERT_|HANDSHAKE_TIMEOUT)|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|HOSTNAME_MISMATCH)/;

const neverConnected = (e: unknown): boolean => {
  for (let x: unknown = e; x instanceof Error; x = x.cause) {
    const c = (x as { code?: unknown }).code;
    if (typeof c === "string" && NOT_CONNECTED.test(c)) return true;
  }
  return false;
};

/** `Retry-After` as whole seconds, or undefined (a date or anything else is not used). */
const waitOf = (h: string | null): number | undefined =>
  h !== null && /^[0-9]{1,9}$/.test(h.trim()) ? Number(h.trim()) : undefined;

export function resendMailSender(options: ResendMailOptions): EmailSend {
  const doFetch = options.fetch ?? fetch;
  return async (mail): Promise<DeliveryAttempt> => {
    let res: Response;
    try {
      res = await doFetch(RESEND_MAIL_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": mail.idempotencyKey,
        },
        body: JSON.stringify({
          from: options.from,
          to: [mail.to],
          subject: mail.subject,
          text: mail.text,
        }),
        signal: AbortSignal.timeout(options.timeoutMs ?? RESEND_MAIL_TIMEOUT_MS),
        redirect: "error",
      });
    } catch (e) {
      // The cause is dropped on purpose: nothing of the request may travel with the answer.
      return {
        provider: "email",
        outcome: "network_error",
        stage: neverConnected(e) ? "connect" : "after_connect",
      };
    }
    let body: unknown;
    try {
      // Read once and bounded: an answer is a few hundred bytes. Not JSON, or cut: null.
      const text = await readCapped(res, 16_384);
      body = text === null ? null : (JSON.parse(text) as unknown);
    } catch {
      body = null;
    }
    const wait = waitOf(res.headers.get("retry-after"));
    return {
      provider: "email",
      outcome: "response",
      status: res.status,
      body,
      ...(wait === undefined ? {} : { retryAfterSeconds: wait }),
    };
  };
}

/** The body as text, or null when it is longer than `cap` bytes (the rest is not read). */
export async function readCapped(res: Response, cap: number): Promise<string | null> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

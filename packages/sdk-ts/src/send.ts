/**
 * The call with its retries (docs/api-spec-v1.md §1.8). The transport sends once; this loop sends
 * again only when `decideRetry` says so, with the same `Idempotency-Key` and the same body, and waits
 * at least what `Retry-After` asked. When it stops, the error thrown is the one of the last attempt:
 * it says how many attempts were made, and, for a request that changes state, whether an earlier
 * attempt may have been done (`outcomeUnknown`) and which key to resend it with.
 *
 * The worst case is `maxRetries` waits of `maxWaitMs` each (10 retries of a day at the limits): both
 * are the caller's to set. A `sleep` that rejects (only one injected for a test can) is thrown as it
 * is, in place of the error of the last attempt.
 */
import { decideRetry } from "./retry.js";
import {
  createTransport,
  type Attempt,
  type Call,
  type NoCredentialTransportOptions,
  type Transport,
  type TransportOptions,
} from "./transport.js";

export interface SenderOptions extends TransportOptions {
  /** Retries after the first attempt (spec §1.8 says when one is allowed); a whole number, 0 to 10. Default 2. */
  readonly maxRetries?: number;
  /** The longest wait before one retry; a longer `Retry-After` is the caller's to handle. From 0 to one day. Default 10 s. */
  readonly maxWaitMs?: number;
  /** For tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** A sender with no credential (`NoCredentialTransportOptions`): only for a route that takes none. */
export type NoCredentialSenderOptions = Omit<SenderOptions, "apiKey"> &
  Pick<NoCredentialTransportOptions, "apiKey">;

const MAX_TIMER_MS = 86_400_000;

export function createSender(options: SenderOptions | NoCredentialSenderOptions) {
  const maxRetries = options.maxRetries ?? 2;
  const maxWaitMs = options.maxWaitMs ?? 10_000;
  // A number that is not one would make the SDK resend without end, or not wait at all.
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10)
    throw new TypeError("maxRetries must be a whole number from 0 to 10");
  // (a timer longer than a day is no timer: setTimeout fires at once for a delay past 2^31 ms)
  if (!Number.isFinite(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > MAX_TIMER_MS)
    throw new TypeError("maxWaitMs must be a number of milliseconds from 0 to one day");
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const transport: Transport = createTransport(options);

  async function send<T>(call: Call): Promise<T> {
    // Checked and built once: the same URL, body and key on every attempt.
    const req = transport.prepare(call);
    let earlierUnanswered = false;
    for (let attempts = 1; ; attempts++) {
      const result: Attempt<T> = await transport.attempt<T>(req, { attempts, earlierUnanswered });
      if (result.ok) return result.value;
      earlierUnanswered ||= result.unanswered;
      const decision = decideRetry({
        method: req.method,
        // only a route that honours the key sets it (spec §1.6): `prepare` makes none for another
        hasIdempotencyKey: req.idempotencyKey !== undefined,
        retriesDone: attempts - 1,
        maxRetries,
        maxWaitMs,
        failure: result.failure,
      });
      if (!decision.retry) throw result.error;
      await sleep(decision.waitMs);
    }
  }

  return { send };
}

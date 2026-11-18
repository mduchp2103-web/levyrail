import type { X402Event } from "./event.js";
import { type SignedDelivery, signDelivery } from "./sign.js";

/** Sends one signed delivery; throws (or rejects) on failure so the event is retried. */
export type Sender = (delivery: SignedDelivery, event: X402Event) => Promise<void>;

export interface Logger {
  warn(message: string, error?: unknown): void;
}

export interface ReporterOptions {
  /** Seller's signing secret (from Levyrail). */
  secret: string;
  /** Where to POST events. Required unless `send` is given. */
  endpoint?: string;
  /** Sent as `X-Levyrail-Key-Id` so the receiver knows which secret to check with. */
  keyId?: string;
  /** Replaces the HTTP POST (tests, or sellers who forward events themselves). */
  send?: Sender;
  /** Most events kept for retry; the oldest is dropped beyond this. Default 1000. */
  maxQueue?: number;
  /** Attempts per event before it is dropped. Default 8. */
  maxAttempts?: number;
  /** First retry delay; doubles each time up to 5 minutes. Default 1000 ms. */
  retryBaseMs?: number;
  /** Timeout of the default HTTP sender. Default 10 000 ms. */
  timeoutMs?: number;
  logger?: Logger;
  now?: () => Date;
}

/** Signs a body for one delivery attempt (default: Levyrail HMAC `v1`). */
export type Signer = (body: string, now: Date) => SignedDelivery;

interface Item {
  event: X402Event;
  attempts: number;
  /** Body to send instead of the v1 event (e.g. a CloudEvent), with its own signer. */
  body?: string;
  signer?: Signer;
}

const MAX_DELAY_MS = 5 * 60_000;

/**
 * Delivers events in the background. `report` never throws and never waits:
 * a failed delivery is logged and kept in a bounded in-memory retry queue.
 */
export class Reporter {
  private readonly queue: Item[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly send: Sender;
  private readonly logger: Logger;
  private readonly now: () => Date;

  constructor(private readonly options: ReporterOptions) {
    if (options.secret === "") throw new RangeError("Levyrail x402: secret must not be empty");
    const { endpoint, timeoutMs = 10_000 } = options;
    if (options.send === undefined && endpoint === undefined) {
      throw new RangeError("Levyrail x402: give either `endpoint` or `send`");
    }
    this.send =
      options.send ??
      (async (d) => {
        const res = await fetch(endpoint ?? "", {
          method: "POST",
          headers: d.headers,
          body: d.body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`Levyrail endpoint answered HTTP ${String(res.status)}`);
      });
    this.logger = options.logger ?? {
      warn: (m, e) => {
        console.warn(m, e);
      },
    };
    this.now = options.now ?? (() => new Date());
  }

  /** Number of events waiting for a retry. */
  get pending(): number {
    return this.queue.length;
  }

  report(event: X402Event, alternative?: { body: string; signer: Signer }): void {
    this.track(this.deliver({ event, attempts: 0, ...alternative }));
  }

  /** Waits for deliveries in progress, then retries everything queued once (for tests and shutdown). */
  async flush(): Promise<void> {
    await Promise.all([...this.inFlight]);
    this.clearTimer();
    const items = this.queue.splice(0);
    await Promise.all(items.map((i) => this.deliver(i)));
  }

  /** Stops the retry timer (queued events stay in memory). */
  close(): void {
    this.clearTimer();
  }

  private track(p: Promise<void>): void {
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p));
  }

  private async deliver(item: Item): Promise<void> {
    const body = item.body ?? JSON.stringify(item.event);
    try {
      // Signed per attempt: the timestamp must be fresh when it arrives.
      const delivery =
        item.signer?.(body, this.now()) ??
        signDelivery(this.options.secret, body, this.now(), this.options.keyId);
      await this.send(delivery, item.event);
    } catch (error) {
      this.retryLater({ ...item, attempts: item.attempts + 1 }, error);
    }
  }

  private retryLater(item: Item, error: unknown): void {
    const tx = item.event.settlement.transaction;
    if (item.attempts >= (this.options.maxAttempts ?? 8)) {
      this.logger.warn(
        `Levyrail x402: dropping event ${tx} after ${String(item.attempts)} attempts`,
        error,
      );
      return;
    }
    this.logger.warn(`Levyrail x402: delivery of ${tx} failed; will retry`, error);
    this.queue.push(item);
    const max = this.options.maxQueue ?? 1000;
    while (this.queue.length > max) {
      const dropped = this.queue.shift();
      this.logger.warn(
        `Levyrail x402: retry queue full (${String(max)}); dropped ${dropped?.event.settlement.transaction ?? "?"}`,
      );
    }
    this.schedule(item.attempts);
  }

  private schedule(attempts: number): void {
    if (this.timer !== undefined) return;
    const delay = Math.min((this.options.retryBaseMs ?? 1000) * 2 ** (attempts - 1), MAX_DELAY_MS);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const items = this.queue.splice(0);
      for (const i of items) this.track(this.deliver(i));
    }, delay);
    this.timer.unref();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

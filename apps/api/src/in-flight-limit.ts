import type { Context, MiddlewareHandler } from "hono";
import { problemResponse } from "./problems.js";

/** ADR-005 §16: the paths a busy process still answers, so that the probe and the platform can ask. */
const NEVER_REFUSED = new Set(["/health", "/ready"]);
/** The largest body any route accepts (ADR-005 §16 point 6). */
export const MAX_RECEIVED_BODY = 512 * 1024;
/** A body announced as this size or less takes the "small" gate. */
const SMALL_BODY = 64 * 1024;
export const BODY_DEADLINE_MS = 2_000;

export interface InFlightLimitOptions {
  readonly max: number;
  /** One line a minute at most when requests were refused: the count and the ceiling, no address, key or path. */
  readonly log?: (message: string) => void;
  readonly now?: () => number;
  /** The whole body must have arrived within this many ms (default 2 000). */
  readonly bodyDeadlineMs?: number;
  /** How many bodies may be waiting to be received at once (defaults 1 000 small, 20 large). */
  readonly waitingReads?: { readonly small: number; readonly large: number };
}

type Received = Uint8Array<ArrayBuffer> | "too_large" | "late";
/** More pieces than this is "too large" whatever their size: a body sent byte by byte (ADR-005 §16 point 6). */
const MAX_PIECES = 2_048;

/** One body being received: the gate can end it (`end`), as can its deadline. */
interface Waiting {
  end(): void;
}

/**
 * The body, whole, within the size, piece and time bounds, in one buffer that grows (a list of
 * tiny pieces costs far more than their bytes). The stream is cancelled when a bound is hit or
 * when the gate ends this read.
 */
async function receive(
  body: ReadableStream<Uint8Array>,
  deadlineMs: number,
  me: Waiting & { ended: Promise<"late"> },
): Promise<Received> {
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => {
      resolve("late");
    }, deadlineMs);
  });
  let buffer = new Uint8Array(new ArrayBuffer(1_024));
  let size = 0;
  let pieces = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), late, me.ended]);
      if (next === "late") {
        void reader.cancel().catch(() => undefined);
        return "late";
      }
      if (next.done) break;
      pieces += 1;
      size += next.value.byteLength;
      if (size > MAX_RECEIVED_BODY || pieces > MAX_PIECES) {
        void reader.cancel().catch(() => undefined);
        return "too_large";
      }
      if (size > buffer.byteLength) {
        const wider = new Uint8Array(
          new ArrayBuffer(Math.min(MAX_RECEIVED_BODY, Math.max(size, 2 * buffer.byteLength))),
        );
        wider.set(buffer.subarray(0, size - next.value.byteLength));
        buffer = wider;
      }
      buffer.set(next.value, size - next.value.byteLength);
    }
  } catch {
    return "late"; // a client that aborted: no body, nothing to run
  } finally {
    clearTimeout(timer);
  }
  const all = new Uint8Array(new ArrayBuffer(size));
  all.set(buffer.subarray(0, size));
  return all;
}

/**
 * At most `max` requests are handled at once by this process (ADR-005 §16, L2-1). A request over
 * the ceiling is refused at once with `503` and `Retry-After: 1`, before any database call and
 * before the per-address counter. A request counts from the moment it is complete (its body has
 * arrived: a request that is still being sent holds no slot, point 6) until its answer is ready
 * (the 503 of the time budget included; the handler of a request that ran out of time may still
 * wait for a connection, which the pool's own timeout ends). It is not an error of the service: the
 * caller sends it again, and `/ready`'s error count does not move.
 */
export function inFlightLimit(opts: InFlightLimitOptions): MiddlewareHandler {
  const now = opts.now ?? Date.now;
  const deadline = opts.bodyDeadlineMs ?? BODY_DEADLINE_MS;
  const gates = { small: opts.waitingReads?.small ?? 1_000, large: opts.waitingReads?.large ?? 20 };
  // The reads still waiting for their bytes, oldest first. A full gate ends the oldest (honest senders
  // finish in milliseconds, so the oldest is almost always a stalled one) and takes the new request.
  const waiting = { small: new Set<Waiting>(), large: new Set<Waiting>() };
  let inFlight = 0;
  let refused = 0;
  let lastLog = 0;
  const busy = (c: Context): Response => {
    refused += 1;
    const t = now();
    if (opts.log !== undefined && t - lastLog >= 60_000) {
      lastLog = t;
      opts.log(
        `in-flight ceiling reached: ${String(refused)} refused since the last line, ceiling ${String(opts.max)}`,
      );
      refused = 0;
    }
    return problemResponse(
      c,
      "service_unavailable",
      { detail: "the service is busy, try again" },
      { "Retry-After": "1" },
    );
  };
  return async (c: Context, next) => {
    if (NEVER_REFUSED.has(c.req.path)) {
      await next();
      return;
    }
    const raw = c.req.raw;
    if (raw.body !== null && raw.method !== "GET" && raw.method !== "HEAD") {
      // A missing or unreadable length is "large": the bytes are not known in advance.
      const header = raw.headers.get("content-length");
      const announced =
        header === null || !/^[0-9]{1,15}$/.test(header) ? Number.NaN : Number(header);
      if (announced > MAX_RECEIVED_BODY) {
        void raw.body.cancel().catch(() => undefined);
        c.res = problemResponse(c, "validation_failed", { detail: "body too large" });
        return;
      }
      const gate = announced <= SMALL_BODY ? "small" : "large";
      const queue = waiting[gate];
      if (queue.size >= gates[gate]) {
        const oldest = queue.values().next().value;
        oldest?.end();
        if (oldest !== undefined) queue.delete(oldest);
      }
      let end: () => void = () => undefined;
      const ended = new Promise<"late">((resolve) => {
        end = () => {
          resolve("late");
        };
      });
      const me: Waiting & { ended: Promise<"late"> } = { end, ended };
      queue.add(me);
      let got: Received;
      try {
        got = await receive(raw.body, deadline, me);
      } finally {
        queue.delete(me);
      }
      if (got === "late" || got === "too_large") {
        // The sender may still be sending: close the connection once the answer is out, so its
        // bytes stop arriving (the stream's cancel alone leaves the socket reading).
        const env = c.env as
          | {
              incoming?: { socket?: { destroy(): void } };
              outgoing?: { once(e: string, f: () => void): void };
            }
          | undefined;
        env?.outgoing?.once("finish", () => {
          env.incoming?.socket?.destroy();
        });
        c.res = problemResponse(c, "validation_failed", {
          detail: got === "late" ? "the body did not arrive in time" : "body too large",
        });
        return;
      }
      c.req.raw = new Request(raw.url, {
        method: raw.method,
        headers: raw.headers,
        signal: raw.signal, // the client's disconnect still reaches the route
        ...(got.byteLength === 0 ? {} : { body: got }),
      });
    }
    if (inFlight >= opts.max) {
      c.res = busy(c);
      return;
    }
    inFlight += 1;
    try {
      await next();
    } finally {
      inFlight -= 1;
    }
  };
}

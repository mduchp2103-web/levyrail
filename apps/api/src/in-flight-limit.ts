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

/** The body, whole, within the size and time bounds; the stream is cancelled when a bound is hit. */
async function receive(body: ReadableStream<Uint8Array>, deadlineMs: number): Promise<Received> {
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => {
      resolve("late");
    }, deadlineMs);
  });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), late]);
      if (next === "late") {
        void reader.cancel().catch(() => undefined);
        return "late";
      }
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_RECEIVED_BODY) {
        void reader.cancel().catch(() => undefined);
        return "too_large";
      }
      chunks.push(next.value);
    }
  } catch {
    return "late"; // a client that aborted: no body, nothing to run
  } finally {
    clearTimeout(timer);
  }
  const all = new Uint8Array(new ArrayBuffer(size));
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.byteLength;
  }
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
  const waiting = { small: 0, large: 0 };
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
      if (waiting[gate] >= gates[gate]) {
        c.res = busy(c);
        return;
      }
      waiting[gate] += 1;
      let got: Received;
      try {
        got = await receive(raw.body, deadline);
      } finally {
        waiting[gate] -= 1;
      }
      if (got === "late" || got === "too_large") {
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

// LEV-004a-2 (Codex reviews of #146 at f417e76 and b20134e): a fetch whose response bodies are
// bounded before anyone parses them. Status and headers always reach the caller — above all the
// provider's request id, needed to reconcile an unknown outcome; only the body is refused.

/** Largest response body read from the provider API (bytes). */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** The body was larger than the limit; nothing of it may be used. */
export class ResponseTooLarge extends Error {
  constructor() {
    super("response body too large");
    this.name = "ResponseTooLarge";
  }
}

/**
 * The provider answered a final status `Response` cannot carry (outside 200–599). The body is
 * dropped; the status and request id are kept here so an unknown outcome can still be reconciled
 * (independent review of #151 at 3499534).
 */
export class UnexpectedStatus extends Error {
  constructor(
    readonly status: number,
    readonly requestId: string | null,
  ) {
    super(`unexpected response status ${String(status)}`);
    this.name = "UnexpectedStatus";
  }
}

/** A body that fails on first read, for a response whose declared length is over the limit. */
const refusedBody = () =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.error(new ResponseTooLarge());
    },
  });

/**
 * Wraps `base` so that every response body — success, error or any other — is cut at `limit`
 * bytes: a declared `content-length` above it is refused at once (the source is cancelled), and a
 * stream without one errors as soon as it passes it. The returned response keeps the original
 * status, status text and headers.
 */
export function boundedFetch(limit = MAX_RESPONSE_BYTES, base: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const res = await base(input, init);
    if (res.status < 200 || res.status > 599) {
      void res.body?.cancel().catch(() => undefined);
      throw new UnexpectedStatus(res.status, res.headers.get("request-id"));
    }
    if (res.body === null) return res;
    const keep = { status: res.status, statusText: res.statusText, headers: res.headers };
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (!Number.isFinite(declared) || declared > limit) {
      // Discard the source without waiting for it: a failing or hanging cancellation must not
      // cost the caller the status and headers already received. Its error is dropped (never
      // logged: it may carry transport details).
      void res.body.cancel().catch(() => undefined);
      return new Response(refusedBody(), keep);
    }
    let bytes = 0;
    const bounded = res.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, ctl) {
          bytes += chunk.byteLength;
          if (bytes > limit) ctl.error(new ResponseTooLarge());
          else ctl.enqueue(chunk);
        },
      }),
    );
    return new Response(bounded, keep);
  };
}

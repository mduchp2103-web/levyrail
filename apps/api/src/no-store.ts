import type { Context, MiddlewareHandler } from "hono";

/**
 * `Cache-Control: no-store` on every answer under `/v1/` that does not set its own (ADR-005 §17;
 * findings F13-27, F10-3, F8-7). Most of `/v1` answers a signed-in person's tenant data, and a cache
 * (a browser's back button, a proxy) must not keep it. A route's own value wins, so the public
 * answers that are cacheable on purpose keep theirs; paths outside `/v1/` are not touched, except `/public/checks/…` (ADR-038). The
 * header is set in place when the answer allows it.
 */
/**
 * The read and the withdrawal of ADR-038 answer one asker only: whatever builds the answer, it is never
 * stored. (The asking route sets its own; switched off, it is the router's 404 byte for byte, so the bare
 * path is not touched here.)
 */
const isPublicCheckPath = (path: string): boolean => {
  const routed = path.replace(/\/{2,}/g, "/").toLowerCase();
  return routed.startsWith("/public/checks/");
};

export function noStoreUnderV1(): MiddlewareHandler {
  return async (c: Context, next) => {
    await next();
    if (!c.req.path.startsWith("/v1/") && !isPublicCheckPath(c.req.path)) return;
    if (c.res.headers.has("Cache-Control")) return;
    // In place; an answer whose headers are immutable (made by `fetch`) is copied (as for the
    // security headers, review of #2271: under `serve()` a copy can drop headers set in place).
    try {
      c.res.headers.set("Cache-Control", "no-store");
    } catch {
      const copy = new Response(c.res.body, c.res);
      copy.headers.set("Cache-Control", "no-store");
      c.res = copy;
    }
  };
}

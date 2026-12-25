/**
 * Response headers every answer of the API carries unless the route set its own (finding X3, the
 * pen test of January will ask for them on day one). The API answers JSON, the CSV export and
 * redirects, never a page: so nothing here may be sniffed as HTML, framed, or send a referrer. The
 * strict transport value is the one of the static sites in `render.yaml`.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "Strict-Transport-Security": "max-age=31536000",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

/** The answer with the headers it lacks added; the same object when it lacks none. */
export function withSecurityHeaders(res: Response): Response {
  const missing = Object.entries(SECURITY_HEADERS).filter(([name]) => !res.headers.has(name));
  if (missing.length === 0) return res;
  try {
    for (const [name, value] of missing) res.headers.set(name, value);
    return res;
  } catch {
    // An answer whose headers are immutable (a response made by `fetch`): the same body and status
    // in a new object.
    const copy = new Response(res.body, res);
    for (const [name, value] of missing) copy.headers.set(name, value);
    return copy;
  }
}

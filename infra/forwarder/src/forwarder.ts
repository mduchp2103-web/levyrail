// The trusted forwarder of ADR-005 §13 item 2 (b): the front that the browser talks to for `/v1/*`,
// `/public/*` and the one receipt keys path. It names the visitor's address to the API and proves with a
// shared secret that it did. Off by default: without both variables it answers 503 and calls nothing.
// The Worker around it is worker.ts.
//
// It must run behind an edge that sets `CF-Connecting-IP` itself and overwrites a caller's value; that
// header is the only source of the address. It writes no log, and no answer of its own holds a value.

export interface ForwarderEnv {
  /** The API's origin, for example `https://api.example.com`. */
  readonly UPSTREAM_ORIGIN?: string;
  /** The same value as `LEVYRAIL_WEB_FORWARD_SECRET` on the API. */
  readonly FORWARD_SECRET?: string;
}

export type Upstream = (request: Request) => Promise<Response>;

const EDGE_ADDRESS_HEADER = "cf-connecting-ip";
const FORWARDER_HEADER = "x-levyrail-forwarder";
const CLIENT_ADDRESS_HEADER = "x-levyrail-client-address";

/** Headers that name an address or vouch for one: a caller's value never goes on. */
const NEVER_FORWARDED = [
  FORWARDER_HEADER,
  CLIENT_ADDRESS_HEADER,
  // The MCP service's own proof (§13 item 6): this front must not relay a guess at it.
  "x-levyrail-mcp-secret",
  EDGE_ADDRESS_HEADER,
  "cf-connecting-ipv6",
  "cf-pseudo-ipv4",
  "forwarded",
  "true-client-ip",
  "x-client-ip",
  "x-forwarded-for",
  "x-real-ip",
  // The API reads none of these; a caller's value is not relayed (defence in depth).
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-http-method-override",
  "proxy-connection",
  "cf-worker",
  // Set by the HTTP client for the upstream's own host.
  "host",
  // Per connection. A caller's `Connection` could also name the two headers set below for removal.
  "connection",
  "keep-alive",
  "te",
  "transfer-encoding",
  "upgrade",
];

/** The methods the API serves. Any other is refused before a request with the secret is built. */
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

/** The one path under `/.well-known` that the web also sends to the API (render.yaml, ADR-018 §6). */
const RECEIPT_KEYS_PATH = "/.well-known/levyrail-receipt-keys.json";

/** The API's rule for the same secret (client-address.ts): 32 or more visible ASCII characters. */
const SECRET = /^[\x21-\x7e]{32,}$/;

function answer(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: { code } }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
function methodNotAllowed(): Response {
  const response = answer(405, "method_not_allowed");
  response.headers.set("Allow", METHODS.join(", "));
  return response;
}
const unavailable = (): Response => answer(503, "service_unavailable");

/** An https origin with nothing after it (http only for a loopback host), or null. */
function originOf(value: string | undefined): string | null {
  if (value === undefined || !URL.canParse(value)) return null;
  const url = new URL(value);
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  return url.href === `${url.origin}/` ? url.origin : null;
}

/**
 * One IPv4 or IPv6 address and nothing else. The URL parser decides, so a list, a port, a zone or a name
 * is refused; the API applies its own `canonicalIp` again and answers 503 to what it does not accept.
 */
function addressOf(value: string | null): string | null {
  const v = value?.trim() ?? "";
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) {
    return v.split(".").every((part) => Number(part) <= 255) ? v : null;
  }
  return /^[0-9a-f:.]+$/i.test(v) && v.includes(":") && URL.canParse(`http://[${v}]/`) ? v : null;
}

/** Decided on the parsed path, so `/v1/../x` is judged as the `/x` that would be sent. */
const isForwardedPath = (path: string): boolean =>
  path === RECEIPT_KEYS_PATH ||
  ((path.startsWith("/v1/") || path.startsWith("/public/")) &&
    // An encoded dot segment or separator could be read as another path further on.
    !/%(2e|2f|5c)/i.test(path));

export async function forward(
  request: Request,
  env: ForwarderEnv,
  upstream: Upstream,
): Promise<Response> {
  const origin = originOf(env.UPSTREAM_ORIGIN);
  const secret = env.FORWARD_SECRET;
  if (origin === null || secret === undefined || !SECRET.test(secret)) return unavailable();

  const url = new URL(request.url);
  if (!isForwardedPath(url.pathname)) return answer(404, "not_found");
  if (!METHODS.includes(request.method)) return methodNotAllowed();

  const address = addressOf(request.headers.get(EDGE_ADDRESS_HEADER));
  if (address === null) return unavailable();

  const headers = new Headers(request.headers);
  for (const name of NEVER_FORWARDED) headers.delete(name);
  headers.set(FORWARDER_HEADER, secret);
  headers.set(CLIENT_ADDRESS_HEADER, address);

  // A redirect is the browser's to follow: followed here, the secret could go to another host.
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    redirect: "manual",
    signal: request.signal,
  };
  if (request.body !== null) {
    init.body = request.body;
    init.duplex = "half";
  }
  try {
    // Once, never again: the outcome of a failed call that changes something is unknown (rule 5).
    return await upstream(new Request(`${origin}${url.pathname}${url.search}`, init));
  } catch {
    // The error's text can hold the request, so it is neither logged nor returned.
    return answer(502, "upstream_unreachable");
  }
}

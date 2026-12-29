/**
 * The HTTP entry (docs/integrations/mcp-server.md, "The HTTP entry"): the same tools as the stdio
 * entry (plus `verify` and `get_verification` when the API serves verifications, as `verifyOffered`
 * decides per request, and `get_confirmations` when it serves confirmations) over the MCP streamable-HTTP transport, stateless, with the agent key in
 * `Authorization: Bearer`. It forwards the key to the API and never verifies, stores or logs it.
 * Nothing survives a request: the SDK client and the server are built from that request's key and
 * dropped when it ends, so two requests in one process can never share a key, a client or an
 * idempotency record. Two things live between requests: the rate limiter's counters
 * (`rate-limit.ts`), kept by the SHA-256 of the key and by address, and whether the API serves
 * confirmations, which its public document says to everyone alike.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createClient } from "@levyrail/sdk";
import { BODY_TIMEOUT_MS, createBodyBudget, type BodyHold } from "./body-budget.js";
import {
  CALL_LIMITS,
  ConfigError,
  publicCheckOf,
  verifyModeOf,
  verifyOffered,
  type VerifyMode,
} from "./config.js";
import { createKeyGate } from "./key-gate.js";
import { DEFAULT_RATE, clientAddress, createRateLimiter, type RateConfig } from "./rate-limit.js";
import { confirmationsOffered, createServer, verificationsOffered } from "./server.js";

const VERIFY_TOOLS = new Set(["verify", "get_verification"]);
/**
 * Whether this JSON-RPC body can see `verify`: the initialize answer (its instructions), the tool
 * list, or a call of one of the two tools. Only these ask `GET /v1/usage`, so other calls cost no
 * extra request. A batch is asked about when any member is.
 */
export function asksAboutVerify(body: unknown): boolean {
  // a batch is one level deep (JSON-RPC 2.0 §6): a nested array is no request
  if (Array.isArray(body)) return body.some((m) => !Array.isArray(m) && asksAboutVerify(m));
  if (typeof body !== "object" || body === null) return false;
  const { method, params } = body as { method?: unknown; params?: unknown };
  if (method === "initialize" || method === "tools/list") return true;
  if (method !== "tools/call" || typeof params !== "object" || params === null) return false;
  const name = (params as { name?: unknown }).name;
  return typeof name === "string" && VERIFY_TOOLS.has(name);
}

/** Whether this message can see `get_confirmations`: the tool list, or a call of that tool. */
export function asksAboutConfirmations(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const { method, params } = body as { method?: unknown; params?: unknown };
  if (method === "tools/list") return true;
  if (method !== "tools/call" || typeof params !== "object" || params === null) return false;
  return (params as { name?: unknown }).name === "get_confirmations";
}

/** As long as the API lets its OpenAPI document be cached (spec §6.6h: five minutes). */
export const OFFER_TTL_MS = 300_000;

/** A look that failed (a limit, a deploy, no answer) is tried again this soon. */
export const OFFER_RETRY_MS = 15_000;

/**
 * The last answer of `ask`, kept for `OFFER_TTL_MS`; calls at the same time share one. `null` (not
 * known) leaves what was known before, no at first, and is asked again after `OFFER_RETRY_MS`.
 */
export function remembered(
  ask: () => Promise<boolean | null>,
  now: () => number,
): () => Promise<boolean> {
  let known = false;
  let until = -Infinity;
  let answer = Promise.resolve(known);
  return () => {
    if (now() >= until) {
      until = now() + OFFER_TTL_MS;
      answer = ask()
        .catch(() => null)
        .then((v) => {
          if (v === null) until = now() + OFFER_RETRY_MS;
          else known = v;
          return known;
        });
    }
    return answer;
  };
}

export const MAX_BODY_BYTES = 1_048_576;
export const MCP_PATH = "/mcp";
export const HEALTH_PATH = "/healthz";

export interface HttpConfig {
  readonly baseUrl: string;
  /** Exact `Origin` values a browser caller may come from. Empty: none. */
  readonly allowedOrigins: readonly string[];
  readonly port: number;
  /** `LEVYRAIL_MCP_VERIFY` (config.ts `verifyModeOf`); absent means `auto`. */
  readonly verify?: VerifyMode;
  /** `LEVYRAIL_MCP_PUBLIC_CHECK=on` (config.ts `publicCheckOf`); absent means off. */
  readonly publicCheck?: true;
  /**
   * `LEVYRAIL_MCP_FORWARD_SECRET` (ADR-005 §13 item 6): with it, every API call made for a user
   * carries `X-Levyrail-Mcp-Secret` and `X-Levyrail-Client-Address` (the address this entry counted),
   * so the API counts that user's address, not the MCP's egress. Absent: neither header is sent.
   */
  readonly forwardSecret?: string;
}

/**
 * 32 or more visible ASCII characters, the API's rule with no cap of its own (ADR-005 §13 item 6).
 * The header names are the API's `MCP_SECRET_HEADER` and `FORWARDED_ADDRESS_HEADER`: a rename on
 * one side puts every MCP user back in the egress bucket, so change both together.
 */
const FORWARD_SECRET_SHAPE = /^[\x21-\x7E]{32,}$/;

/** The environment only. No key is read: this entry holds none. */
export function loadHttpConfig(env: Readonly<Record<string, string | undefined>>): HttpConfig {
  const baseUrl = env.LEVYRAIL_API_URL ?? "";
  if (baseUrl === "") throw new ConfigError("LEVYRAIL_API_URL is not set");
  try {
    // the address is checked by the SDK itself; the key here is a placeholder, not a secret
    createClient({ apiKey: "lr_test_placeholder", baseUrl });
  } catch {
    throw new ConfigError(
      "LEVYRAIL_API_URL must be an https address (or http to localhost) with no user name, query or fragment",
    );
  }
  const port = env.PORT === undefined || env.PORT === "" ? 3000 : Number(env.PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new ConfigError("PORT must be a port number");
  const allowedOrigins = (env.LEVYRAIL_MCP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o !== "");
  const verify = verifyModeOf(env);
  const publicCheck = publicCheckOf(env);
  const secret = env.LEVYRAIL_MCP_FORWARD_SECRET ?? "";
  if (secret !== "" && !FORWARD_SECRET_SHAPE.test(secret))
    // the name, never the value
    throw new ConfigError(
      "LEVYRAIL_MCP_FORWARD_SECRET must be 32 or more visible ASCII characters (no spaces)",
    );
  // only when the variable says on or off: an absent mode is `auto`, as before
  return {
    baseUrl,
    allowedOrigins,
    port,
    ...(verify === "auto" ? {} : { verify }),
    ...(publicCheck ? { publicCheck } : {}),
    ...(secret === "" ? {} : { forwardSecret: secret }),
  };
}

/**
 * The `fetch` of one request's client with the two headers of ADR-005 §13 item 6 added, or `send`
 * itself when there is no secret or no address. Only the SDK's calls to `LEVYRAIL_API_URL` go
 * through it; the caller's own headers never reach the API (the SDK builds every header it sends).
 */
function naming(
  send: typeof fetch,
  secret: string | undefined,
  address: string | null,
): typeof fetch {
  if (secret === undefined || address === null) return send;
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("x-levyrail-mcp-secret", secret);
    headers.set("x-levyrail-client-address", address);
    return send(input, { ...init, headers });
  };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
const rpcError = (status: number, code: number, message: string, headers = {}): Response =>
  json(status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);

/** `Bearer lr_…`: a value of any other shape is not forwarded (a cheap guard, the API still decides). */
const KEY_SHAPE = /^Bearer (lr_[\x21-\x7E]{1,252})$/i;

/** The bearer key, or `null` when there is none to forward. The value is never echoed. */
function bearer(req: Request): string | null {
  const m = KEY_SHAPE.exec(req.headers.get("authorization") ?? "");
  return m?.[1] ?? null;
}

/** Why a body was not read. A connection whose body is still arriving is closed. */
const UNREAD = {
  body_too_large: { status: 413, headers: {} },
  body_timeout: { status: 408, headers: { connection: "close" } },
  too_many_bodies: { status: 503, headers: { connection: "close", "retry-after": "1" } },
} as const;

/**
 * The body as text, or why not: over the limit, not whole in `timeoutMs`, or more than `hold` lets
 * this process keep. It stops reading as soon as it is known. The bytes stay counted in `hold` until
 * the caller releases it.
 */
async function readBody(
  req: Request,
  hold: BodyHold,
  timeoutMs: number,
): Promise<{ text: string } | { refused: keyof typeof UNREAD }> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { refused: "body_too_large" };
  if (req.body === null) return { text: "" };
  const reader = req.body.getReader();
  // one buffer that grows, and one signal: a caller may cut a body into pieces of one byte, so nothing is
  // kept for a piece (neither the piece nor a listener on a promise)
  let buffer = Buffer.alloc(0);
  let size = 0;
  const late = new AbortController();
  const timer = setTimeout(() => {
    late.abort();
    void reader.cancel().catch(() => undefined);
  }, timeoutMs);
  try {
    for (;;) {
      const got = await reader.read();
      if (late.signal.aborted) return { refused: "body_timeout" };
      if (got.done) break;
      const end = size + got.value.byteLength;
      if (end > MAX_BODY_BYTES) {
        reader.releaseLock(); // not cancelled, which would end the connection: the listener reads it away
        return { refused: "body_too_large" };
      }
      if (!hold.take(got.value.byteLength)) return { refused: "too_many_bodies" };
      if (end > buffer.byteLength) {
        const wider = Buffer.allocUnsafe(Math.min(MAX_BODY_BYTES, Math.max(end, 2 * size, 1024)));
        buffer.copy(wider, 0, 0, size);
        buffer = wider;
      }
      buffer.set(got.value, size);
      size = end;
    }
  } finally {
    clearTimeout(timer);
  }
  return { text: buffer.toString("utf8", 0, size) };
}

export interface HandlerOptions {
  /** The limits (default: `DEFAULT_RATE`; `http-main.ts` reads them from the environment). */
  readonly rate?: RateConfig;
  /** The clock of the limits, for a test that must not wait. */
  readonly now?: () => number;
  /** How long a body may take to arrive (default: `BODY_TIMEOUT_MS`), for a test that must not wait. */
  readonly bodyTimeoutMs?: number;
}

/** What the listener knows about the connection and a `Request` does not carry. */
export interface ConnectionInfo {
  readonly remoteAddress?: string | undefined;
}

export function createHttpHandler(
  config: HttpConfig,
  options: HandlerOptions = {},
): (req: Request, connection?: ConnectionInfo) => Promise<Response> {
  const rate = options.rate ?? DEFAULT_RATE;
  const limiter = createRateLimiter(rate, options.now);
  // keys the API has not accepted yet spend only a fixed share of its budget
  const gate = createKeyGate(rate, options.now);
  const bodies = createBodyBudget();
  const serveConfirmations = remembered(
    () => confirmationsOffered(config.baseUrl),
    options.now ?? Date.now,
  );
  return async (req, connection = {}) => {
    const path = new URL(req.url).pathname;
    if (path === HEALTH_PATH)
      return req.method === "GET"
        ? new Response("ok", { status: 200, headers: { "cache-control": "no-store" } })
        : json(405, { error: "method_not_allowed" }, { allow: "GET" });
    if (path !== MCP_PATH) return json(404, { error: "not_found" });
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" }, { allow: "POST" });

    // a browser page must not drive a visitor's key (DNS rebinding): refuse any Origin not listed
    const origin = req.headers.get("origin");
    if (origin !== null && !config.allowedOrigins.includes(origin))
      return json(403, { error: "origin_not_allowed" });

    const apiKey = bearer(req);
    // before anything is read or forwarded: one tenant's burst must not refuse another's calls
    const address = clientAddress(
      req.headers.get("x-forwarded-for"),
      connection.remoteAddress,
      rate.trustedProxyHops,
    );
    const accepted = apiKey !== null && gate.proven(apiKey);
    const wait = limiter.check({ key: apiKey, address, accepted });
    if (wait > 0) return json(429, { error: "rate_limited" }, { "retry-after": String(wait) });
    if (apiKey === null)
      return json(401, { error: "missing_key" }, { "www-authenticate": 'Bearer realm="levyrail"' });

    // the body counts as held until the answer is there, whatever the answer is
    const hold = bodies.open(address);
    try {
      return await answer(req, apiKey, address, hold);
    } finally {
      hold.release();
    }
  };

  async function answer(
    req: Request,
    apiKey: string,
    address: string | null,
    hold: BodyHold,
  ): Promise<Response> {
    const body = await readBody(req, hold, options.bodyTimeoutMs ?? BODY_TIMEOUT_MS);
    if ("refused" in body) {
      const { status, headers } = UNREAD[body.refused];
      return json(status, { error: body.refused }, headers);
    }
    const { text } = body;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return rpcError(400, -32700, "parse error");
    }
    // one request is one message: the limits above counted one, so an array (a JSON-RPC batch, which
    // MCP dropped in 2025-06-18) is refused whole
    if (Array.isArray(parsed))
      return rpcError(400, -32600, "send one JSON-RPC message per request, not a batch");

    try {
      // built per request, from this request's key, and dropped below: nothing of a key is kept
      const send = naming(gate.fetchFor(apiKey, address), config.forwardSecret, address);
      const client = createClient({ apiKey, baseUrl: config.baseUrl, ...CALL_LIMITS, fetch: send });
      // verify is offered only once the API serves verifications (ADR-032; rule 10), unless
      // LEVYRAIL_MCP_VERIFY says on or off
      const [verify, confirmations] = await Promise.all([
        asksAboutVerify(parsed) && verifyOffered(config.verify, () => verificationsOffered(client)),
        asksAboutConfirmations(parsed) && serveConfirmations(),
      ]);
      const server = createServer(client, {
        apiKey,
        verify,
        confirmations,
        ...(config.publicCheck === true
          ? { publicCheck: { baseUrl: config.baseUrl, fetch: send } }
          : {}),
      });
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await server.connect(transport);
      const headers = new Headers(req.headers);
      headers.set("accept", "application/json, text/event-stream"); // a client that omits it is served
      headers.set("content-type", "application/json");
      const forwarded = new Request(req.url, { method: "POST", headers, body: text });
      const response = await transport.handleRequest(forwarded, { parsedBody: parsed });
      await server.close();
      return response;
    } catch {
      // nothing from the cause is passed on: it could carry the key
      return rpcError(500, -32603, "internal error");
    }
  }
}

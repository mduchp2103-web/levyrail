import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { isIP } from "node:net";
import { classifyHop, pinnedLookup } from "./bounded.js";

/**
 * The bounded sender of outbound webhooks (ADR-028 §2.5a). It is `bounded()`'s checks for a
 * customer-chosen URL, plus one fact the other readers do not give: whether the request left
 * (`requestSent`), because rule 5 of the repo turns on it: a failure before the request left is
 * known and may be retried; once it has left and no status line came back, the outcome is unknown.
 */
export interface WebhookPostOptions {
  /** ADR-001b/001c: exact hosts that may resolve to loopback/private, in development only. */
  readonly devPrivateHosts: ReadonlySet<string>;
  /** One deadline for the lookup, the connection, the request and the answer. Default 10 s. */
  readonly timeoutMs?: number;
  /** The answer's body is read up to this many bytes and dropped. Default 64 KiB. */
  readonly maxBytes?: number;
  /** Development CA (tests, local stack); refused outside LEVYRAIL_ENV=development. */
  readonly ca?: string;
  /** A port other than 443, for a local test server; refused outside LEVYRAIL_ENV=development. */
  readonly port?: number;
  readonly lookup?: (host: string) => Promise<{ address: string; family: number }[]>;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** The only headers the sender writes; a caller cannot add another (ADR-028 §2.4). */
export interface WebhookHeaders {
  /** `webhook-id`: the event id, kept by every retry. */
  readonly id: string;
  /** `webhook-timestamp`: Unix seconds at sending. */
  readonly timestamp: string;
  /** `webhook-signature`: `v1,<base64 HMAC>`. */
  readonly signature: string;
}

/**
 * The failures that are the sender's to name; the worker adds `http`, `redirect` and the rest.
 * There is no `too_large`: once a status line has arrived, a long answer body changes nothing.
 */
export type WebhookFailure =
  "blocked_host" | "blocked_address" | "dns" | "connect" | "tls" | "timeout";

/** No URL, no address and no body of the receiver is in a result (ADR-028 §2.5a). */
export type WebhookPost =
  | {
      readonly kind: "response";
      /** A final answer of any status. A redirect is returned as it is and never followed. */
      readonly status: number;
      /** Always true: a status line cannot arrive before the request left. */
      readonly requestSent: true;
      /** The `Retry-After` header as sent, or null; the worker bounds it. */
      readonly retryAfter: string | null;
    }
  | {
      readonly kind: "error";
      readonly error: WebhookFailure;
      /** True once the TLS handshake completed: from then on the receiver may have acted. */
      readonly requestSent: boolean;
    };

class Stop extends Error {
  constructor(
    readonly code: WebhookFailure,
    readonly sent = false,
  ) {
    super(code);
  }
}

const TLS_CODE =
  /^(ERR_TLS_|ERR_SSL_|ERR_OSSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|HOSTNAME_MISMATCH|EPROTO)/;

/**
 * One `POST` of `body` (JSON) to `link` with the three `webhook-*` headers: HTTPS on port 443 only,
 * a host name (never an IP literal), no user information; the host's addresses all public (a
 * metadata address never), the connection pinned to the checked address, the certificate always
 * verified, one deadline, the answer's body capped, never a redirect. Never retried here.
 */
export async function boundedPostWebhook(
  link: string,
  opts: WebhookPostOptions,
  headers: WebhookHeaders,
  body: string,
): Promise<WebhookPost> {
  const env = opts.env ?? process.env;
  const development = env.LEVYRAIL_ENV === "development";
  if ((opts.ca !== undefined || opts.port !== undefined) && !development)
    throw new Error("dev_option_outside_development");
  // A header value the sender would send must be one it can send: Node refuses CR, LF and wide
  // characters inside the request constructor, which would read as a connection failure and be
  // retried for a day. It is a programming error of the caller, like a dev option in production.
  if (
    !/^[A-Za-z0-9:_-]{1,255}$/.test(headers.id) ||
    !/^[0-9]{1,12}$/.test(headers.timestamp) ||
    !/^v1,[A-Za-z0-9+/=]{1,512}( v1,[A-Za-z0-9+/=]{1,512}){0,3}$/.test(headers.signature)
  )
    throw new Error("invalid_webhook_header");
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 10_000);
  const maxBytes = opts.maxBytes ?? 64 * 1024;
  const lookup = opts.lookup ?? ((h: string) => dnsLookup(h, { all: true }));
  // An object, not a variable: a callback sets it and the compiler cannot see that.
  const state = { sent: false };
  try {
    if (!URL.canParse(link)) throw new Stop("blocked_host");
    const url = new URL(link);
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      host === "" ||
      isIP(host) !== 0 ||
      (url.port !== "" && url.port !== "443" && opts.port === undefined)
    )
      throw new Stop("blocked_host");
    // The lookup counts against the same deadline as everything after it. A lookup that fails is
    // `dns`; one that outlasts the deadline is `timeout`; neither has sent anything.
    const addresses = await Promise.race([
      Promise.resolve()
        .then(() => lookup(host))
        .catch(() => {
          throw new Stop("dns");
        }),
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(new Stop("timeout"));
        signal.addEventListener(
          "abort",
          () => {
            reject(new Stop("timeout"));
          },
          { once: true },
        );
      }),
    ]);
    const first = addresses[0];
    if (first === undefined) throw new Stop("dns");
    if (classifyHop(addresses, host, development, opts.devPrivateHosts) === "refused")
      throw new Stop("blocked_address");
    signal.throwIfAborted();

    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      // F13-19: Node answers an upgrade (101) with neither `response` nor `error`, and a later abort
      // with no event either, so the upgrade settles the call here. The abort listener is a defence:
      // Node's own \`signal\` handling has settled every other case tried, before it fires.
      const onAbort = () => {
        req.destroy();
        reject(new Error("aborted"));
      };
      const req = request(
        url,
        {
          method: "POST",
          signal,
          agent: false,
          ...(opts.port !== undefined ? { port: opts.port } : {}),
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(body)),
            "user-agent": "Levyrail-Webhooks/1",
            "webhook-id": headers.id,
            "webhook-timestamp": headers.timestamp,
            "webhook-signature": headers.signature,
          },
          ...(opts.ca !== undefined ? { ca: opts.ca } : {}),
          lookup: pinnedLookup(first.address, first.family),
        },
        (r) => {
          signal.removeEventListener("abort", onAbort);
          resolve(r);
        },
      );
      signal.addEventListener("abort", onAbort, { once: true });
      req.once("upgrade", (_r, socket) => {
        signal.removeEventListener("abort", onAbort);
        socket.destroy();
        req.destroy();
        reject(new Error("upgrade"));
      });
      // Node writes the request as soon as the handshake is done, so this is the last point at
      // which "it did not leave" can be said.
      req.once("socket", (socket) => {
        socket.once("secureConnect", () => {
          state.sent = true;
        });
      });
      req.once("error", (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      });
      req.end(body);
    });
    const status = res.statusCode ?? 0;
    const retryAfter = res.headers["retry-after"];
    // The body is read and dropped: once a status line has arrived, the status alone decides.
    let bytes = 0;
    try {
      for await (const chunk of res as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          res.destroy();
          break;
        }
      }
    } catch {
      /* a cut or slow body changes nothing after the status line */
    }
    return {
      kind: "response",
      status,
      requestSent: true,
      retryAfter: typeof retryAfter === "string" ? retryAfter.slice(0, 200) : null,
    };
  } catch (e) {
    if (e instanceof Stop) return { kind: "error", error: e.code, requestSent: e.sent };
    if (signal.aborted) return { kind: "error", error: "timeout", requestSent: state.sent };
    const code = (e as { code?: unknown }).code;
    const tls = typeof code === "string" && TLS_CODE.test(code);
    return {
      kind: "error",
      error: !state.sent && tls ? "tls" : "connect",
      requestSent: state.sent,
    };
  }
}

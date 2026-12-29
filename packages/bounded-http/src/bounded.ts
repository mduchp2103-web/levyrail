import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { type LookupFunction, isIP } from "node:net";
import { request } from "node:https";
import { classifyAddress, isMetadataAddress } from "./address.js";

export interface BoundedGetOptions {
  /** Hosts the read may touch; every redirect is re-checked against them. */
  readonly allowedHosts: ReadonlySet<string>;
  /** ADR-001b/001c: exact hosts that may resolve to loopback/private, in development only. */
  readonly devPrivateHosts: ReadonlySet<string>;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxRedirects?: number;
  /**
   * Extra request headers: the customer's credential of the connector read (F1 spec §4). Only
   * with `maxRedirects: 0`, so a credential is never sent to a second URL.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Response headers to return, by lower-case name, from the final answer (2xx or not). Only these
   * are returned, each as one string; a header that is absent or sent more than once is left out
   * (never joined). Default:
   * none, and the result has no `headers` field.
   */
  readonly keepHeaders?: readonly string[];
  /**
   * A `GET` only: read at most this many bytes of a final answer outside 200–299 and return them as
   * `body` of its `http_error` (a provider's error code tells one refusal from another), never more
   * than `maxBytes`. A longer body, or one cut off or still arriving at the deadline, is not
   * returned (`body: null`) and is not an error: the status stands. A whole number, 0 or more, else
   * the call throws. Default: the body is not read.
   */
  readonly errorBodyBytes?: number;
  /** A further rule for every URL of the read, redirects included; a refused one is `blocked_host`. */
  readonly acceptUrl?: (url: URL) => boolean;
  /** Sent as `user-agent` to every URL of the read. Default: none is sent. */
  readonly userAgent?: string;
  /** Adds `facts` to a `response` (`AnswerFacts`). Default: none. */
  readonly withFacts?: boolean;
  /** Development CA (tests, local stack); refused outside LEVYRAIL_ENV=development. */
  readonly ca?: string;
  readonly lookup?: (host: string) => Promise<{ address: string; family: number }[]>;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export type FetchFailure =
  | "invalid_url"
  | "blocked_host"
  | "blocked_address"
  | "redirect_limit"
  | "timeout"
  | "too_large"
  | "http_error"
  | "transport";

class Stop extends Error {
  constructor(readonly code: Exclude<FetchFailure, "invalid_url" | "http_error">) {
    super(code);
  }
}

/** Origin and path only: no userinfo, query or fragment ever goes into evidence. */
export const cleanUrl = (u: URL) => `${u.protocol}//${u.host}${u.pathname}`;

/**
 * One hop's resolved addresses (ADR-001c §3–§4): "refused" if any address is a metadata endpoint
 * or is neither public nor an allowed development address; otherwise "dev_allowed" if any
 * address used the development allowance, else "public". Decided over all addresses at once, so
 * the result never depends on their order.
 */
export function classifyHop(
  addresses: readonly { readonly address: string }[],
  host: string,
  development: boolean,
  devPrivateHosts: ReadonlySet<string>,
): "public" | "dev_allowed" | "refused" {
  if (addresses.length === 0) return "refused";
  let dev = false;
  for (const { address } of addresses) {
    // ADR-001c §4: metadata endpoints are refused first, whatever the host or environment.
    if (isMetadataAddress(address)) return "refused";
    const c = classifyAddress(address);
    if (c === "public") continue;
    if ((c === "private" || c === "loopback") && development && devPrivateHosts.has(host)) {
      dev = true;
      continue;
    }
    return "refused";
  }
  return dev ? "dev_allowed" : "public";
}

/**
 * The `lookup` of a request pinned to an address already checked. Node asks with { all: true } when
 * it races address families, and then expects a list. It answers on a later turn (F13-1), so that
 * a connection error is always an `error` of the request, which the caller handles.
 */
export function pinnedLookup(address: string, family: number): LookupFunction {
  return ((_h: string, o: { all?: boolean }, cb: (...args: unknown[]) => void) => {
    setImmediate(() => {
      if (o.all === true) cb(null, [{ address, family }]);
      else cb(null, address, family);
    });
  }) as LookupFunction;
}

/** What every outcome of a bounded read carries; never an address, never a body. */
interface Trace {
  /** The link as asked, cleaned; null when it is not a URL. */
  readonly url: string | null;
  readonly redirects: readonly { readonly status: number; readonly location: string }[];
  /** "dev_allowed" once any hop that passed used the development allowance. */
  readonly addressClass: "public" | "dev_allowed";
  /** True once a hop's addresses passed the checks: only then is `addressClass` a fact. */
  readonly classified: boolean;
}

export type BoundedRead = Trace &
  (
    | { readonly kind: "error"; readonly error: Exclude<FetchFailure, "http_error"> }
    /** A final response outside 200–299; its body is not read. */
    | {
        readonly kind: "error";
        readonly error: "http_error";
        readonly finalUrl: string;
        readonly status: number;
        /** With `keepHeaders` only. */
        readonly headers?: Readonly<Record<string, string>>;
        /** With `errorBodyBytes` only: the body, or null when it was longer than allowed. */
        readonly body?: Buffer | null;
      }
    /**
     * A final 2xx response whose whole body was read within the cap and before the deadline. From
     * `boundedPostForm` and `boundedPostJson`, a final response of any status.
     */
    | {
        readonly kind: "response";
        readonly finalUrl: string;
        readonly status: number;
        readonly body: Buffer;
        /** With `keepHeaders` only. */
        readonly headers?: Readonly<Record<string, string>>;
        /** With `withFacts` only. */
        readonly facts?: AnswerFacts;
      }
  );

/** What `keepHeaders` and `body` alone cannot say about an answer. */
export interface AnswerFacts {
  /** Names of `keepHeaders` sent more than once: left out of `headers`, yet not absent. */
  readonly repeatedHeaders: readonly string[];
  /**
   * Whether the answer said where its body ends (a length or chunks). Without that, a connection cut
   * half-way looks like a normal end.
   */
  readonly endKnown: boolean;
  /** Whether the body was sent in another coding than chunks (`Transfer-Encoding: gzip, chunked`). */
  readonly transferCoded: boolean;
}

const factsOf = (res: IncomingMessage, names: readonly string[]): AnswerFacts => ({
  repeatedHeaders: names
    .map((n) => n.toLowerCase())
    .filter((n) => (res.headersDistinct[n]?.length ?? 0) > 1),
  // Node reads a body by these two only, and has refused an answer with both.
  endKnown:
    res.headers["content-length"] !== undefined ||
    /(^|,)\s*chunked\s*$/i.test(res.headers["transfer-encoding"] ?? ""),
  transferCoded: !/^\s*(chunked)?\s*$/i.test(res.headers["transfer-encoding"] ?? ""),
});

/** The named headers of an answer, each as one string; absent or repeated ones are left out. */
function kept(res: IncomingMessage, names: readonly string[] | undefined) {
  if (names === undefined) return {};
  const headers: Record<string, string> = {};
  for (const name of names) {
    // `headersDistinct`: Node joins a repeated header into one string ("1, 999") in `headers`, and a
    // caller reading the first number of it would read a value the server did not send alone.
    const v = res.headersDistinct[name.toLowerCase()];
    if (v?.length === 1 && v[0] !== undefined) headers[name.toLowerCase()] = v[0];
  }
  return { headers };
}

/**
 * The bounded anonymous read of ADR-001 §8 / ADR-001b / ADR-001c §3–§4, shared by `public_url`
 * and `http_check`: HTTPS GET with no credentials and no cookies, at most 3 redirects each
 * re-checked (https, no userinfo, allowlisted host, resolved addresses), 10 s for the whole
 * read, body ≤ 2 MB, certificate always verified, the connection pinned to the checked address.
 * Private and loopback addresses only for an exact development host in development; link-local
 * and reserved never.
 */
export function boundedGet(
  link: string,
  opts: BoundedGetOptions,
  accept: string,
): Promise<BoundedRead> {
  return bounded(link, opts, accept, null);
}

/**
 * One bounded `POST` of a form (ADR-011b §2.2: the token exchange of a connector read), under
 * the checks of `boundedGet`: allowed host, checked and pinned address, verified certificate, one
 * deadline, the size cap. It never follows a redirect (`redirect_limit`), so the form reaches one
 * URL only. Unlike a read, a final answer outside 200–299 is a `response` too, with its status
 * and its body: the caller has to tell one refusal from another. Never retried here.
 */
export function boundedPostForm(
  link: string,
  opts: Omit<BoundedGetOptions, "maxRedirects" | "headers">,
  form: URLSearchParams,
): Promise<BoundedRead> {
  return bounded(link, { ...opts, maxRedirects: 0 }, "application/json", form.toString());
}

/**
 * One bounded `POST` of a JSON body (ADR-012 §2.4: the VIES question of the `vat.info` job), under
 * the same rules as `boundedPostForm`: allowed host, checked and pinned address, verified
 * certificate, one deadline, the size cap, never a redirect (`redirect_limit`). Caller headers
 * (a credential, ADR-023a §4) reach this one URL only; `accept`, `content-type` and
 * `content-length` are always this function's own. A final answer of any status is a `response`.
 * Never retried here.
 */
export function boundedPostJson(
  link: string,
  opts: Omit<BoundedGetOptions, "maxRedirects">,
  json: string,
): Promise<BoundedRead> {
  return bounded(link, { ...opts, maxRedirects: 0 }, "application/json", json, "application/json");
}

/**
 * One bounded `POST` of raw bytes (ADR-035 §3.2: a DER `TimeStampReq` as
 * `application/timestamp-query`), under the checks of `boundedGet`: allowed host, checked and pinned
 * address, verified certificate, one deadline, the size cap. It never follows a redirect
 * (`redirect_limit`), so the caller's credential header reaches one URL only. A final answer of any
 * status is a `response` with its status and body. Never retried here.
 */
export function boundedPostBytes(
  link: string,
  opts: Omit<BoundedGetOptions, "maxRedirects" | "errorBodyBytes">,
  body: Uint8Array,
  contentType: string,
  accept: string,
): Promise<BoundedRead> {
  return bounded(link, { ...opts, maxRedirects: 0 }, accept, body, contentType);
}

/**
 * One bounded `DELETE` with no body (ADR-011c §2 item 5: the refused-write probe of a WooCommerce
 * key, at connect only), under the checks of `boundedGet`: allowed host, checked and pinned
 * address, verified certificate, one deadline, the size cap. It never follows a redirect
 * (`redirect_limit`), so the caller's credential header reaches one URL only. A final answer of any
 * status is a `response` with its status and body: the caller tells one refusal from another.
 * Never retried here, and no read port may import it (a test of the worker's port lists its
 * methods).
 */
export function boundedDelete(
  link: string,
  opts: Omit<BoundedGetOptions, "maxRedirects" | "errorBodyBytes">,
  accept = "application/json",
): Promise<BoundedRead> {
  return bounded(link, { ...opts, maxRedirects: 0 }, accept, null, undefined, "DELETE");
}

async function bounded(
  link: string,
  opts: BoundedGetOptions,
  accept: string,
  form: string | Uint8Array | null,
  bodyType = "application/x-www-form-urlencoded",
  method: "GET" | "POST" | "DELETE" = form === null ? "GET" : "POST",
): Promise<BoundedRead> {
  const env = opts.env ?? process.env;
  const development = env.LEVYRAIL_ENV === "development";
  if (opts.ca !== undefined && !development) throw new Error("dev_ca_outside_development");
  if (opts.headers !== undefined && opts.maxRedirects !== 0)
    throw new Error("headers_need_no_redirect");
  const cap = opts.errorBodyBytes;
  if (cap !== undefined && !(Number.isSafeInteger(cap) && cap >= 0))
    throw new Error("error_body_bytes_invalid");
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 10_000);
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const lookup = opts.lookup ?? ((h: string) => dnsLookup(h, { all: true }));
  const redirects: { status: number; location: string }[] = [];
  let addressClass: "public" | "dev_allowed" = "public";
  // True once a hop's addresses passed the checks: from then on every outcome, unknown included,
  // records the address class in its column, so a dev exception is never lost (review of #128).
  let classified = false;
  const start: URL | null = URL.canParse(link) ? new URL(link) : null;
  const trace = (): Trace => ({
    url: start === null ? null : cleanUrl(start),
    redirects,
    addressClass,
    classified,
  });
  if (start === null) return { ...trace(), kind: "error", error: "invalid_url" };
  let url: URL = start;
  try {
    for (let hop = 0; ; hop++) {
      const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        !opts.allowedHosts.has(host) ||
        opts.acceptUrl?.(url) === false
      )
        throw new Stop("blocked_host");
      // The lookup counts against the same deadline as the request and the body.
      // A host that is an address is checked itself (F16-25): the socket asks no lookup for it.
      const literal = isIP(host);
      const addresses = await Promise.race([
        literal === 0 ? lookup(host) : [{ address: host, family: literal }],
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
      const hopClass = classifyHop(addresses, host, development, opts.devPrivateHosts);
      if (first === undefined || hopClass === "refused") throw new Stop("blocked_address");
      // Only a hop whose addresses all passed may change the recorded class (review of #138).
      if (hopClass === "dev_allowed") addressClass = "dev_allowed";
      classified = true;
      signal.throwIfAborted();
      const target: URL = url;
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        // F13-19: Node answers an upgrade (101) with neither `response` nor `error`, and a later abort
        // with no event either, so the upgrade settles the call here. The abort listener is a defence:
        // Node's own `signal` handling has settled every other case tried, before it fires.
        const onAbort = () => {
          req.destroy();
          reject(new Error("aborted"));
        };
        const req = request(
          target,
          {
            method,
            signal,
            agent: false,
            headers: {
              ...opts.headers,
              accept,
              ...(opts.userAgent !== undefined ? { "user-agent": opts.userAgent } : {}),
              ...(form === null
                ? {}
                : {
                    "content-type": bodyType,
                    "content-length": String(Buffer.byteLength(form)),
                  }),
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
        req.once("error", (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        });
        req.end(form ?? undefined);
      });
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(status) && location !== undefined) {
        res.destroy();
        if (!URL.canParse(location, target)) throw new Stop("blocked_host");
        const next: URL = new URL(location, target);
        redirects.push({ status, location: cleanUrl(next) });
        if (hop + 1 > (opts.maxRedirects ?? 3)) throw new Stop("redirect_limit");
        url = next;
        continue;
      }
      if (method === "GET" && (status < 200 || status >= 300)) {
        let body: { body?: Buffer | null } = {};
        if (cap !== undefined) {
          // Never more than the size cap of a read, whatever the caller asked.
          const limit = Math.min(cap, maxBytes);
          const chunks: Buffer[] = [];
          let bytes = 0;
          try {
            for await (const chunk of res as AsyncIterable<Buffer>) {
              bytes += chunk.length;
              if (bytes > limit) break;
              chunks.push(chunk);
            }
          } catch {
            // A body cut off or stalled to the deadline: the status is known, the body is not.
            bytes = Number.POSITIVE_INFINITY;
          }
          // A body with no length that the deadline cut ends as if whole (see below): not returned.
          if (signal.aborted) bytes = Number.POSITIVE_INFINITY;
          body = { body: bytes > limit ? null : Buffer.concat(chunks) };
        }
        res.destroy();
        return {
          ...trace(),
          kind: "error",
          error: "http_error",
          finalUrl: cleanUrl(target),
          status,
          ...kept(res, opts.keepHeaders),
          ...body,
        };
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of res as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          res.destroy();
          throw new Stop("too_large");
        }
        chunks.push(chunk);
      }
      // A body with no length ends when the connection closes, and the deadline's abort closes it:
      // Node then reports a normal end. A body read up to the deadline is never a whole body.
      signal.throwIfAborted();
      return {
        ...trace(),
        kind: "response",
        finalUrl: cleanUrl(target),
        status,
        body: Buffer.concat(chunks),
        ...kept(res, opts.keepHeaders),
        ...(opts.withFacts === true ? { facts: factsOf(res, opts.keepHeaders ?? []) } : {}),
      };
    }
  } catch (e) {
    if (e instanceof Stop) return { ...trace(), kind: "error", error: e.code };
    return { ...trace(), kind: "error", error: signal.aborted ? "timeout" : "transport" };
  }
}

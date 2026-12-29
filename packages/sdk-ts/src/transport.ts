/**
 * One request to the API and what came back (docs/api-spec-v1.md §1.6–§1.8). This file sends a
 * request once: it never sends one again. The loop that does is the client's, by `decideRetry`; this
 * hands it, for each attempt, either the value or the failure and the error to throw.
 *
 * What it keeps from going wrong (hard rule 5): the bearer key goes only to an https address (or
 * http to this computer), a redirect is refused and never followed, an id that is not a UUID never
 * reaches a path, and a request that changes state whose answer is lost or is not the API's own is
 * marked `outcomeUnknown`, never "failed". Nothing here puts the key in an error.
 *
 * `outcomeUnknown` (hard rule 5) is set for a request that changes state when: no answer came; a
 * 5xx, a 408 or a 499 is not the API's own (no `application/problem+json`: a proxy, a gateway); a 2xx
 * cannot be read or is no object; or the API answered 5xx with a code that does not say "nothing was written" (spec
 * §1.7, §1.8: only `cms_unavailable` and `kill_switch_busy` do). A 4xx problem is a refusal, and so is
 * any other bare 4xx.
 */
import { LevyrailError, LevyrailNetworkError, type FieldError } from "./errors.js";
import { parseRetryAfter, type Failure } from "./retry.js";

export interface TransportOptions {
  /** An agent key or a human key (`lr_test_…`, `lr_live_…`), sent as `Authorization: Bearer`. */
  readonly apiKey: string;
  readonly baseUrl?: string;
  /** Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Per attempt; finite, from 1 ms to one day. Default 30 s. */
  readonly timeoutMs?: number;
  /** For tests: the clock a `Retry-After` date is read against. */
  readonly now?: () => number;
  /** Makes the `Idempotency-Key` of a call that creates something. Default `crypto.randomUUID`. */
  readonly newIdempotencyKey?: () => string;
}

/**
 * The same options with no credential, for a route the spec marks `none` (the public receipt,
 * §6.6): no `Authorization` header and no cookie is ever sent. Not a `ClientOptions`: a client
 * always has a key.
 */
export type NoCredentialTransportOptions = Omit<TransportOptions, "apiKey"> & {
  readonly apiKey: typeof NO_CREDENTIAL;
};
/**
 * The one value that means "send no credential". A symbol the package does not export: no caller
 * can pass it to `createClient`, typed or not, so a client never goes out without its key.
 */
export const NO_CREDENTIAL: unique symbol = Symbol("no credential");

/** Per call. */
export interface CallOptions {
  /** Your own `Idempotency-Key` (1–255 printable ASCII characters); the SDK makes one otherwise. */
  readonly idempotencyKey?: string;
}

export interface Call {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  /** The path, with `{id}` where the id goes. */
  readonly path: string;
  /** A member that is not a string or a number is left out. */
  readonly query?: object;
  readonly body?: unknown;
  /** The route takes an `Idempotency-Key` (spec §1.6): a create route. */
  readonly creates?: boolean;
  readonly options?: CallOptions;
  /** Replaces `{id}` in `path`; it must be a UUID. */
  readonly id?: string;
  /** The answer is a file of this type (the evidence pack, spec §6.6i): its bytes, never parsed. */
  readonly file?: "application/zip";
}

/** A call that has been checked: everything an attempt needs, built once and reused by each. */
export interface Prepared {
  readonly method: Call["method"];
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
  /** The key of this call, the same on every attempt: that is what makes a resend safe. */
  readonly idempotencyKey: string | undefined;
  /** See `Call.file`. */
  readonly file: Call["file"];
}

export type Attempt<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      /** What `decideRetry` needs. */
      readonly failure: Failure;
      /** This attempt may have changed state although it got no usable answer. */
      readonly unanswered: boolean;
      readonly error: LevyrailError | LevyrailNetworkError;
    };

/** Which attempt this is, and whether an earlier one of the same call went unanswered. */
export interface AttemptInfo {
  readonly attempts: number;
  readonly earlierUnanswered: boolean;
}

const DEFAULT_BASE_URL = "https://api.levyrail.com";
const KEY_PATTERN = /^[\x21-\x7E]+$/;
const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7E]{1,255}$/;
/** An answer larger than this is not read: an API answer is far smaller (spec §1.9: 512 KiB bodies). */
const MAX_ANSWER_BYTES = 1_048_576;
/** A file is read up to the evidence pack's own limit (ADR-034 §4.1: 25 MiB). */
const MAX_FILE_BYTES = 25 * 1_048_576;
/** A timer longer than a day is no timer: `setTimeout` fires at once for a delay past 2^31 ms. */
const MAX_TIMER_MS = 86_400_000;
/** 5xx problem codes of the spec that say nothing was written (§1.7 `cms_unavailable`, §1.8). */
const NOTHING_WRITTEN = new Set(["cms_unavailable", "kill_switch_busy"]);
const PROBLEM_JSON = /^application\/problem\+json(?:\s*;|$)/i;
/** An amount in atomic units of an asset: a decimal string, never a number (spec §4.14). */
const ATOMIC = /^(0|[1-9][0-9]{0,77})$/;
/** A `reason` is a word of a closed list (spec §4.1b), never prose: anything else is dropped. */
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const fieldErrors = (v: unknown): FieldError[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out: FieldError[] = [];
  for (const item of v as unknown[])
    if (isRecord(item) && typeof item.path === "string" && typeof item.message === "string")
      out.push({ path: item.path, message: item.message });
  return out;
};

/** The API never redirects (a browser's `manual` answer is opaque, with a status of 0). */
const isRedirect = (res: Response): boolean =>
  res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400);

/**
 * The bearer key goes to this address with every request: https, or http to this computer (a mock
 * or a local test). No user name, query or fragment: they would be sent or lost. The message never
 * repeats the address, which may hold a secret.
 */
export function checkBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("baseUrl must be an https address (or http to localhost)");
  }
  const safe =
    url.protocol === "https:" || (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname));
  // (a bare `?` or `#` leaves `search` and `hash` empty, and would swallow every path after it)
  if (
    !safe ||
    url.username !== "" ||
    url.password !== "" ||
    value.includes("?") ||
    value.includes("#")
  )
    throw new TypeError(
      "baseUrl must be an https address (or http to localhost) with no user name, query or fragment",
    );
  return value.replace(/\/+$/, "");
}

/**
 * Is the answer sent as it is, with no `Content-Encoding`? What `fetch` does with an encoded one depends
 * on the runtime: it may hand over the encoded bytes, or a part of the file, with no error.
 */
const isPlain = (res: Response): boolean =>
  /^(identity)?$/i.test((res.headers.get("Content-Encoding") ?? "").trim());

/** The bytes of an answer, or `undefined` once it is over the limit (the rest is never read). */
async function readLimited(res: Response, limit: number): Promise<Uint8Array | undefined> {
  if (res.body === null) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      void reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return all;
}

/** A path carries an id only if it is a UUID: `..`, `a/b` and `?x=1` never leave it. */
export function checkId(value: string): string {
  if (!UUID.test(value)) throw new TypeError("an id is a UUID");
  return value;
}

/**
 * The body as JSON text, or a `TypeError`: a number that is not finite (`JSON.stringify` writes `null`,
 * which is another action than the caller's), or nesting past what can be written.
 */
function bodyText(body: unknown): string {
  try {
    return JSON.stringify(body, (_key, v: unknown) => {
      if (typeof v === "number" && !Number.isFinite(v))
        throw new TypeError("a number that is not finite is not JSON");
      return v;
    });
  } catch (e) {
    if (e instanceof RangeError)
      throw new TypeError("the body is nested too deeply, or too long", { cause: e });
    throw e;
  }
}

export function createTransport(options: TransportOptions | NoCredentialTransportOptions) {
  const apiKey = options.apiKey;
  // (`typeof`: `test` turns null into "null", which would pass and be sent as a key)
  if (apiKey !== NO_CREDENTIAL && (typeof apiKey !== "string" || !KEY_PATTERN.test(apiKey)))
    throw new TypeError("apiKey must be a non-empty string of printable characters, no spaces");
  const baseUrl = checkBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS)
    throw new TypeError("timeoutMs must be a number of milliseconds from 1 to one day");
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const now = options.now ?? (() => Date.now());
  const newKey = options.newIdempotencyKey ?? (() => crypto.randomUUID());

  /** Checks a call and builds the request, once: nothing is sent if anything in it is wrong. */
  function prepare(call: Call): Prepared {
    // A path starts with one `/`: `@host/x` after the base address would name another host.
    if (!/^\/(?!\/)/.test(call.path)) throw new TypeError("a path starts with a single /");
    const path = call.id === undefined ? call.path : call.path.replace("{id}", checkId(call.id));
    const key = call.creates === true ? (call.options?.idempotencyKey ?? newKey()) : undefined;
    if (key !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(key))
      throw new TypeError("idempotencyKey must be 1 to 255 printable ASCII characters");
    // ADR-020 §2.1: a key that starts with `user:` is a person's; the API refuses it from an agent.
    if (key?.startsWith("user:") === true)
      throw new TypeError(
        "idempotencyKey must not start with user: (reserved for a person's keys)",
      );
    const query = Object.entries(call.query ?? {})
      .filter(
        (e): e is [string, string | number] =>
          typeof e[1] === "string" || (typeof e[1] === "number" && Number.isFinite(e[1])),
      )
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join("&");
    // (no `Authorization` here: a `Prepared` is a thing a caller may log, the key must not be in it)
    const headers: Record<string, string> = {
      Accept:
        call.file === undefined ? "application/json" : `${call.file}, application/problem+json`,
    };
    // (a browser does not let a page set this one and ignores it)
    if (call.file !== undefined) headers["Accept-Encoding"] = "identity";
    if (call.body !== undefined) headers["Content-Type"] = "application/json";
    // An RFC 9651 string: a quote and a backslash inside are escaped with a backslash.
    if (key !== undefined) headers["Idempotency-Key"] = `"${key.replace(/[\\"]/g, "\\$&")}"`;
    return {
      method: call.method,
      url: `${baseUrl}${path}${query === "" ? "" : `?${query}`}`,
      headers,
      body: call.body === undefined ? undefined : bodyText(call.body),
      idempotencyKey: key,
      file: call.file,
    };
  }

  /** One attempt: sent once, never again. */
  async function attempt<T>(
    req: Prepared,
    info: AttemptInfo = { attempts: 1, earlierUnanswered: false },
  ): Promise<Attempt<T>> {
    const changesState = req.method !== "GET";
    const fail = (
      failure: Failure,
      unanswered: boolean,
      error: LevyrailError | LevyrailNetworkError,
    ): Attempt<T> => ({ ok: false, failure, unanswered, error });
    const keyed = req.idempotencyKey === undefined ? {} : { idempotencyKey: req.idempotencyKey };

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    let res: Response;
    let bytes: Uint8Array | undefined;
    try {
      res = await doFetch(req.url, {
        method: req.method,
        ...(apiKey === NO_CREDENTIAL
          ? // nothing that names anyone: no key, and no cookie a browser would add on its own
            { headers: req.headers, credentials: "omit" as const }
          : { headers: { ...req.headers, Authorization: `Bearer ${apiKey}` } }),
        signal: controller.signal,
        // The API never redirects. A redirect would send the same request, and the key, to a place
        // the caller did not name, so it is refused, not followed.
        redirect: "manual",
        ...(req.body === undefined ? {} : { body: req.body }),
      });
      if (!isRedirect(res)) {
        // Not read past the limit, whatever the answer declares: a gateway may stream without end.
        const limit = req.file !== undefined && res.ok ? MAX_FILE_BYTES : MAX_ANSWER_BYTES;
        const declared = Number(res.headers.get("Content-Length") ?? "0");
        if (declared > limit) void res.body?.cancel().catch(() => undefined);
        else bytes = await readLimited(res, limit);
      }
    } catch {
      // Any request that changes state may have been done, key or not (hard rule 5).
      return fail(
        { kind: "network" },
        changesState,
        new LevyrailNetworkError({
          timedOut: controller.signal.aborted,
          outcomeUnknown: changesState,
          attempts: info.attempts,
          ...keyed,
        }),
      );
    } finally {
      clearTimeout(timer);
    }

    // Once any attempt of a call that changes state got no answer, the call may have been done,
    // whatever the later attempts were answered (spec §1.8).
    const known = (unknownNow: boolean) => ({
      attempts: info.attempts,
      outcomeUnknown: info.earlierUnanswered || unknownNow,
      ...keyed,
    });

    if (isRedirect(res)) {
      const error = new LevyrailError({
        status: res.status,
        code: "unexpected_redirect",
        retryable: false,
        ...known(false),
      });
      return fail({ kind: "http", status: res.status }, false, error);
    }
    // A gateway's answer that is not the API's, given when it may have handed the request on: a 5xx,
    // a 408 or a 499. A request that changes state may then be done.
    const unproven =
      changesState && (res.status >= 500 || res.status === 408 || res.status === 499);
    // An answer that cannot be read (too big, or a success that is not JSON) leaves nothing to rely
    // on for a request that changes state: replay it with its key, or read the result.
    const unreadable = changesState && (res.ok || unproven);
    const invalid = (): Attempt<T> =>
      fail(
        { kind: "http", status: res.status },
        unreadable,
        new LevyrailError({
          status: res.status,
          code: "invalid_response",
          retryable: false,
          ...known(unreadable),
        }),
      );
    if (bytes === undefined) return invalid(); // over the limit
    if (req.file !== undefined && res.ok) {
      // a whole file of the type asked for, or an error: never a page of a proxy, never a part, never
      // an encoded answer
      const type = (res.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
      return res.status === 200 && type === req.file && isPlain(res) && bytes.byteLength > 0
        ? { ok: true, value: bytes as T }
        : invalid();
    }
    const text = new TextDecoder().decode(bytes);

    let json: unknown;
    let parsed = true;
    try {
      json = text === "" ? undefined : JSON.parse(text);
    } catch {
      parsed = false;
    }
    // A 2xx is the answer, whatever it says: a 202 or an `UNKNOWN` outcome is a value to read, never
    // an error to retry (spec §1.8). One that is not JSON is not an answer to rely on, and an empty
    // one is only a 204 (a proxy that cut a 200 short leaves nothing to rely on either). Every route
    // answers an object: a bare list, `null`, number, text or boolean is not an answer.
    if (res.ok)
      return parsed && (text === "" ? res.status === 204 : isRecord(json))
        ? { ok: true, value: json as T }
        : invalid();

    const asked = parseRetryAfter(res.headers.get("Retry-After"), now());
    const retryAfterSeconds = asked !== undefined && "seconds" in asked ? asked.seconds : undefined;
    const after = retryAfterSeconds === undefined ? {} : { retryAfterSeconds };
    const unreadableAfter =
      asked !== undefined && "unreadable" in asked ? { retryAfterUnreadable: true } : {};

    // Only a problem document is the API's own word (a proxy may answer JSON with a `code` too).
    if (
      PROBLEM_JSON.test(res.headers.get("Content-Type") ?? "") &&
      isRecord(json) &&
      typeof json.code === "string"
    ) {
      // A 4xx is a refusal. A 5xx of the API is one only where the spec says nothing was written;
      // the commit may have happened before the failure (hard rule 5).
      const retryable = json.retryable === true;
      const errors = fieldErrors(json.errors);
      const maybeDone = changesState && res.status >= 500 && !NOTHING_WRITTEN.has(json.code);
      return fail(
        { kind: "problem", retryable, ...after, ...unreadableAfter },
        maybeDone,
        new LevyrailError({
          status: res.status,
          code: json.code,
          retryable,
          ...known(maybeDone),
          ...(typeof json.title === "string" ? { title: json.title } : {}),
          ...(typeof json.detail === "string" ? { detail: json.detail } : {}),
          ...(typeof json.remediation === "string" ? { remediation: json.remediation } : {}),
          ...(errors === undefined ? {} : { errors }),
          ...(typeof json.scope === "string" ? { scope: json.scope } : {}),
          ...(typeof json.limit === "string" ? { limit: json.limit } : {}),
          ...(typeof json.held === "string" && ATOMIC.test(json.held) ? { held: json.held } : {}),
          ...(typeof json.reason === "string" && REASON.test(json.reason)
            ? { reason: json.reason }
            : {}),
          ...after,
        }),
      );
    }
    return fail(
      { kind: "http", status: res.status, ...after, ...unreadableAfter },
      unproven,
      new LevyrailError({
        status: res.status,
        code: "unknown",
        retryable: false,
        ...known(unproven),
        ...after,
      }),
    );
  }

  /** Checks the call, sends it once, returns the value or throws the error. */
  async function send<T>(call: Call): Promise<T> {
    const result = await attempt<T>(prepare(call));
    if (result.ok) return result.value;
    throw result.error;
  }

  return { prepare, attempt, send };
}

export type Transport = ReturnType<typeof createTransport>;

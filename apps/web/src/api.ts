/**
 * The only way the dashboard talks to the API (ADR-002, ADR-005 §2.3): same origin, the session
 * cookie sent by the browser, `X-CSRF-Token` on every write, RFC 9457 problems turned into
 * `ApiProblem`. The browser never holds an API key.
 */
export interface Problem {
  readonly status: number;
  readonly code: string;
  readonly title?: string;
  readonly detail?: string;
  /** `Retry-After` in seconds when the answer gave one as delta-seconds (spec §1.7). */
  readonly retryAfterSeconds?: number;
  /** Of an `export_too_large` (ADR-027 §2.7): the number of rows of the month. */
  readonly rows?: number;
}

export class ApiProblem extends Error {
  override readonly name = "ApiProblem";
  constructor(readonly problem: Problem) {
    super(problem.code);
  }
}

/**
 * True only when the server itself refused the request: a 4xx problem with a code of its own.
 * Anything else (no answer, a 5xx, a proxy's page, a 2xx that is not JSON) says nothing about
 * whether a write was applied, so a screen must not claim that it was not (hard rule 5).
 */
export function isDefiniteRefusal(err: unknown): err is ApiProblem {
  return (
    err instanceof ApiProblem &&
    err.problem.status >= 400 &&
    err.problem.status < 500 &&
    err.problem.code !== "unknown" &&
    err.problem.code !== "invalid_response"
  );
}

/**
 * Thrown when a request has not been answered in full within its limit. It is not an
 * `ApiProblem`: nothing is known about whether a write was applied (`isDefiniteRefusal` is false).
 */
export class RequestTimeout extends Error {
  override readonly name = "RequestTimeout";
}

/** One limit for every request, from the call to the end of the body. */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Thrown instead of an answer whose session tag is not the one of the session this tab shows
 * (ADR-005 §9, #340): the shared cookie became another session's. The body is never read.
 */
export class SessionTagMismatch extends Error {
  override readonly name = "SessionTagMismatch";
}

/** The requests that ask or set the session; their tag is adopted, never compared. */
const SESSION_ASK = (method: string, path: string) =>
  (method === "GET" && /^\/v1\/session(\?|$)/.test(path)) ||
  (method === "POST" && path === "/v1/auth/magic-link/verify") ||
  // The code of the sign-in e-mail starts a session as its link does (ADR-005b §2.2).
  (method === "POST" && path === "/v1/auth/sign-in-code/verify") ||
  // The client switch (ADR-005 §12 item 5) answers as a sign-in does: a new session, a new tag.
  (method === "POST" && path === "/v1/session/client") ||
  // The second step's verify and confirm answer with a new session as a sign-in does (ADR-041).
  (method === "POST" && path === "/v1/auth/second-step/verify") ||
  (method === "POST" && path === "/v1/auth/second-step/confirm");

/** A problem body that says `session_changed`: safe to surface, it holds no tenant data. */
function isSessionChanged(text: string): boolean {
  try {
    return (JSON.parse(text) as { code?: unknown } | null)?.code === "session_changed";
  } catch {
    return false;
  }
}

/** Thrown instead of a response that arrived after the tenant (session) changed. */
export class StaleResponse extends Error {
  override readonly name = "StaleResponse";
}

const CSRF_COOKIE = "__Host-levyrail_csrf";
const READS = new Set(["GET", "HEAD"]);
// Reads the API guards with the CSRF token as well: the key list (spec §6.1, §6.4) and the routes
// behind `signedInGate` (apps/api/src/routes/signed-in.ts: "CSRF is asked of every method"), and
// the client list, which names tenants (ADR-005 §12 item 8), and the Slack installation read
// (spec §4.15), and `GET /v1/connectors/accounts/{id}/public-links` (ADR-037: the count the revoke
// dialog shows).
// One line: csrf-read-drift.test.ts reads this literal.
// prettier-ignore
const CSRF_READ = /^(?:.*\/)?v1\/(?:api-keys|report|report\/export|connectors\/accounts|clients|chat\/slack\/installation|webhooks\/endpoints)(?:\/[^/?#]+\/public-links)?(?:[?#]|$)/;

export function readCsrfCookie(cookie: string): string | null {
  for (const part of cookie.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === CSRF_COOKIE) {
      try {
        return decodeURIComponent(rest.join("="));
      } catch {
        // Malformed value: send no header; the server then refuses the write (csrf_failed).
        return null;
      }
    }
  }
  return null;
}

/** What a request may carry besides its body. */
export interface RequestOptions {
  /**
   * The `Idempotency-Key` of a create route (spec §1.6), sent as an RFC 9651 string. The caller
   * makes it once per thing to create and sends the same one on every retry of it.
   */
  readonly idempotencyKey?: string;
  /**
   * The answer is a file of this media type (`text/csv`, ADR-027 §2.7): a 2xx is read as bytes
   * (a BOM is kept) and returned as `FileAnswer`; a 2xx of another type is `invalid_response`.
   * Every check of a JSON request applies the same way, and a problem is still a problem.
   */
  readonly file?: string;
}

/** A 2xx answer of a request made with `file`. */
export interface FileAnswer {
  readonly bytes: ArrayBuffer;
  readonly type: string;
}

/** `Retry-After` as delta-seconds; an HTTP date or anything else gives nothing. */
function retryAfter(header: string | null): number | undefined {
  return header !== null && /^\s*\d{1,7}\s*$/.test(header) ? Number(header.trim()) : undefined;
}

export interface ApiClient {
  request<T>(method: string, path: string, body?: unknown, options?: RequestOptions): Promise<T>;
  /** Call on sign-in, sign-out or org switch: answers to earlier requests are discarded. */
  resetScope(): void;
  /**
   * Whether the browser holds a session's CSRF cookie: a hint only (a session may still have
   * ended), used to decide what to ask for early. Absent: not known.
   */
  hasSessionCookie?(): boolean;
}

export function createApiClient(
  fetchImpl: typeof fetch = (...a) => fetch(...a),
  cookie: () => string = () => document.cookie,
  { timeoutMs = REQUEST_TIMEOUT_MS }: { timeoutMs?: number } = {},
): ApiClient {
  let scope = 0;
  // The tag of the session this tab shows; null until the API has sent one (it may not yet).
  let tag: string | null = null;
  let asked = 0; // how many session questions have been issued
  return {
    hasSessionCookie: () => readCsrfCookie(cookie()) !== null,
    resetScope() {
      scope += 1;
    },
    async request<T>(
      method: string,
      path: string,
      body?: unknown,
      options?: RequestOptions,
    ): Promise<T> {
      const issuedIn = scope;
      const mine = SESSION_ASK(method, path) ? ++asked : 0;
      const headers: Record<string, string> = { Accept: "application/json" };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const key = options?.idempotencyKey;
      if (key !== undefined) {
        // RFC 9651 string: printable ASCII, 1–255 characters, no quote or backslash to escape.
        if (!/^[\x20-\x21\x23-\x5b\x5d-\x7e]{1,255}$/.test(key))
          throw new Error("an Idempotency-Key must be 1–255 printable characters");
        headers["Idempotency-Key"] = `"${key}"`;
      }
      const sendsCsrf = !READS.has(method) || (method === "GET" && CSRF_READ.test(path));
      if (sendsCsrf) {
        const csrf = readCsrfCookie(cookie());
        if (csrf !== null) headers["X-CSRF-Token"] = csrf;
      }
      if (!READS.has(method)) {
        // Optional for the API; it refuses with 409 session_changed when the cookie is another's.
        if (tag !== null) headers["Levyrail-Expected-Session"] = tag;
      }
      // The limit covers the answer and its body. It abandons the request, never repeats it.
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new RequestTimeout(path));
          controller.abort();
        }, timeoutMs);
      });
      const file = options?.file;
      let res: Response;
      let raw: string | ArrayBuffer;
      try {
        [res, raw] = await Promise.race([
          (async () => {
            const r = await fetchImpl(path, {
              method,
              headers,
              credentials: "same-origin",
              signal: controller.signal,
              ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
            // A file is read as bytes: decoding it as text would drop its BOM.
            return [
              r,
              file !== undefined && r.ok ? await r.arrayBuffer() : await r.text(),
            ] as const;
          })(),
          expired,
        ]);
      } finally {
        clearTimeout(timer);
      }
      const text = typeof raw === "string" ? raw : "";
      if (issuedIn !== scope) throw new StaleResponse(path);
      const answerTag = res.headers.get("Levyrail-Session");
      if (SESSION_ASK(method, path)) {
        // Only the question asked last may set the tag; a tagless answer to a check keeps the
        // known tag (a rollback of the API is not a new session), a tagless verify forgets it.
        if (res.ok && asked === mine) {
          if (answerTag !== null) tag = answerTag;
          else if (method === "POST") tag = null;
        } else if (res.status === 401) tag = null;
      } else if (res.status === 401 || (method === "DELETE" && path === "/v1/session" && res.ok)) {
        tag = null; // the session ended: nothing to compare until the next sign-in
      } else if (tag !== null && !path.startsWith("/v1/auth/")) {
        const foreign = answerTag === null ? res.ok : answerTag !== tag;
        // `409 session_changed` carries the tag of the session found: it is the refusal itself.
        if (foreign && !(res.status === 409 && isSessionChanged(text)))
          throw new SessionTagMismatch(path);
      }
      if (file !== undefined && res.ok) {
        const type = res.headers.get("Content-Type") ?? "";
        const media = type.split(";")[0]?.trim().toLowerCase() ?? "";
        if (typeof raw === "string" || res.status !== 200 || media !== file)
          throw new ApiProblem({ status: res.status, code: "invalid_response" });
        const answer: FileAnswer = { bytes: raw, type };
        return answer as T;
      }
      let json: unknown = null;
      let parsed = true;
      try {
        if (text !== "") json = JSON.parse(text);
      } catch {
        // Not JSON: a proxy's error page, or the static site answering for an API path.
        parsed = false;
      }
      if (res.ok && !parsed) throw new ApiProblem({ status: res.status, code: "invalid_response" });
      if (!res.ok) {
        const p = (json ?? {}) as Partial<Problem>;
        const wait = retryAfter(res.headers.get("Retry-After"));
        throw new ApiProblem({
          status: res.status,
          code: typeof p.code === "string" ? p.code : "unknown",
          ...(typeof p.title === "string" ? { title: p.title } : {}),
          ...(typeof p.detail === "string" ? { detail: p.detail } : {}),
          ...(wait === undefined ? {} : { retryAfterSeconds: wait }),
          ...(typeof p.rows === "number" && Number.isSafeInteger(p.rows) && p.rows >= 0
            ? { rows: p.rows }
            : {}),
        });
      }
      return json as T;
    },
  };
}

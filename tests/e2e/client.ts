/**
 * HTTP client of the end-to-end journey (LEV-018). It talks to a running stack only: the docker
 * compose stack of issue #176 now, staging from 18 Dec. Nothing here imports product code, so
 * the journey sees exactly what a customer's agent sees.
 *
 * Two bug patterns of docs/escapes.md are built in: a redirect is never followed (a POST is never
 * sent twice), and one deadline covers the headers and the whole body.
 */

export const DEFAULT_TIMEOUT_MS = 10_000;

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  /** The raw body, so two answers can be compared byte for byte (generic 404, rule 2). */
  readonly text: string;
}

export interface RequestOptions {
  readonly method?: "GET" | "POST" | "DELETE";
  /** Agent or human API key (`Authorization: Bearer`). */
  readonly bearer?: string;
  readonly idempotencyKey?: string;
  /** A dashboard session: its cookies, and its CSRF token for a write (ADR-005 §2.3). */
  readonly session?: { readonly cookie: string; readonly csrf?: string };
  readonly body?: unknown;
  readonly timeoutMs?: number;
}

export interface Stack {
  readonly baseUrl: URL;
  request(path: string, options?: RequestOptions): Promise<Reply>;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The stack under test, from `E2E_BASE_URL`, or null when it is not set (the journey is then
 * skipped). Plain `http` is accepted only for a loopback host; anything else must be `https`.
 */
export function stackFromEnv(env: Record<string, string | undefined> = process.env): Stack | null {
  const raw = env.E2E_BASE_URL;
  if (raw === undefined || raw === "") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("E2E_BASE_URL is not a URL");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
    throw new Error("E2E_BASE_URL must have no credentials, query or fragment");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname)))
    throw new Error("E2E_BASE_URL must be https, or http on a loopback host");
  return stack(url);
}

export function stack(baseUrl: URL): Stack {
  return {
    baseUrl,
    async request(path, options = {}) {
      if (!path.startsWith("/")) throw new Error("path must start with /");
      const headers: Record<string, string> = { Accept: "application/json" };
      if (options.bearer !== undefined) headers.Authorization = `Bearer ${options.bearer}`;
      if (options.idempotencyKey !== undefined)
        headers["Idempotency-Key"] = `"${options.idempotencyKey}"`;
      if (options.session !== undefined) {
        headers.Cookie = options.session.cookie;
        if (options.session.csrf !== undefined) headers["X-CSRF-Token"] = options.session.csrf;
      }
      if (options.body !== undefined) headers["Content-Type"] = "application/json";
      // One deadline for the headers and the body: a body that stalls still ends at it. The
      // deadline is our own promise, raced against both steps: undici holds its abort listener
      // weakly, so after a garbage collection the fetch signal alone may never reach the body
      // read (issue #354). The signal still frees the connection when it does reach it.
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new DOMException("request deadline passed", "TimeoutError");
          controller.abort(error);
          reject(error);
        }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      });
      let response: Response | undefined;
      try {
        response = await Promise.race([
          fetch(new URL(path, baseUrl), {
            method: options.method ?? (options.body === undefined ? "GET" : "POST"),
            headers,
            body: options.body === undefined ? null : JSON.stringify(options.body),
            redirect: "error",
            signal: controller.signal,
          }),
          deadline,
        ]);
        const text = await Promise.race([response.text(), deadline]);
        return { status: response.status, headers: response.headers, text };
      } catch (error) {
        response?.body?.cancel().catch(() => undefined);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Parses a JSON body; a non-JSON body is a failure of the step, with the status in the message. */
export function json(reply: Reply): unknown {
  try {
    return JSON.parse(reply.text);
  } catch {
    throw new Error(`expected a JSON body, got status ${reply.status}`);
  }
}

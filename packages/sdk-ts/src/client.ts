import { LevyrailError, LevyrailNetworkError, type FieldError } from "./errors.js";
import type { components } from "./generated/openapi.js";
import { decideRetry, parseRetryAfter, type Failure } from "./retry.js";

/** The schemas of the public OpenAPI document (docs/api-spec-v1.md), by name. */
export type Schemas = components["schemas"];

export interface ClientOptions {
  /** An agent key or a human key (`lr_test_…`, `lr_live_…`). It is sent as `Authorization: Bearer`. */
  readonly apiKey: string;
  readonly baseUrl?: string;
  /** Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Retries after the first attempt (spec §1.8 says when one is allowed); a whole number, 0 to 10. Default 2. */
  readonly maxRetries?: number;
  /** The longest wait before one retry; a longer `Retry-After` is the caller's to handle. Finite, 0 or more. Default 10 s. */
  readonly maxWaitMs?: number;
  /** Per attempt; finite, at least 1. Default 30 s. */
  readonly timeoutMs?: number;
  /** For tests. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** For tests: the clock a `Retry-After` date is read against. Default `Date.now`. */
  readonly now?: () => number;
  /** Makes the `Idempotency-Key` of a call that creates something. Default `crypto.randomUUID`. */
  readonly newIdempotencyKey?: () => string;
}

/** Per call. */
export interface CallOptions {
  /** Your own `Idempotency-Key` (1–255 printable ASCII characters); the SDK makes one otherwise. */
  readonly idempotencyKey?: string;
}

/** Query parameters: a member that is not a string or a number is left out. */
type Query = object;

interface Call {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly query?: Query;
  readonly body?: unknown;
  /** The route takes an `Idempotency-Key` (spec §1.6): a create route. */
  readonly creates?: boolean;
  readonly options?: CallOptions;
  /** The id that replaces `{id}` in `path`; it is checked to be a UUID before anything is sent. */
  readonly id?: string;
}

const DEFAULT_BASE_URL = "https://api.levyrail.com";
const KEY_PATTERN = /^[\x21-\x7E]+$/;
const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7E]{1,255}$/;

/** An answer larger than this is not read: an API answer is far smaller (spec §1.9: 512 KiB bodies). */
const MAX_ANSWER_CHARS = 1_048_576;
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

export interface ActionListQuery {
  readonly authorization_status?: string;
  readonly execution_status?: string;
  readonly verification_status?: string;
  readonly type?: string;
  readonly execution_mode?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

/** The path of a route carries an id only if it is a UUID: `..`, `a/b` and `?x=1` never leave it. */
function checkId(value: string): string {
  if (!UUID.test(value)) throw new TypeError("an id is a UUID");
  return value;
}

/** The API never redirects (a browser's `manual` answer is opaque, with a status of 0). */
const isRedirect = (res: Response): boolean =>
  res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400);

export function createClient(options: ClientOptions) {
  if (!KEY_PATTERN.test(options.apiKey))
    throw new TypeError("apiKey must be a non-empty string of printable characters, no spaces");
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const maxRetries = options.maxRetries ?? 2;
  const maxWaitMs = options.maxWaitMs ?? 10_000;
  const timeoutMs = options.timeoutMs ?? 30_000;
  // A number that is not one would make the SDK resend without end, or not wait at all.
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10)
    throw new TypeError("maxRetries must be a whole number from 0 to 10");
  if (!Number.isFinite(maxWaitMs) || maxWaitMs < 0)
    throw new TypeError("maxWaitMs must be a finite number of milliseconds, 0 or more");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1)
    throw new TypeError("timeoutMs must be a finite number of milliseconds, at least 1");
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const newKey = options.newIdempotencyKey ?? (() => crypto.randomUUID());

  async function send<T>(call: Call): Promise<T> {
    const path = call.id === undefined ? call.path : call.path.replace("{id}", checkId(call.id));
    const key = call.creates === true ? (call.options?.idempotencyKey ?? newKey()) : undefined;
    if (key !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(key))
      throw new TypeError("idempotencyKey must be 1 to 255 printable ASCII characters");
    const query = Object.entries(call.query ?? {})
      .filter(
        (e): e is [string, string | number] => typeof e[1] === "string" || typeof e[1] === "number",
      )
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join("&");
    const url = `${baseUrl}${path}${query === "" ? "" : `?${query}`}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${options.apiKey}`,
      Accept: "application/json",
    };
    if (call.body !== undefined) headers["Content-Type"] = "application/json";
    // The same key on every attempt of this call: that is what makes a resend safe.
    // (an RFC 9651 string: a quote and a backslash inside are escaped with a backslash)
    if (key !== undefined) headers["Idempotency-Key"] = `"${key.replace(/[\\"]/g, "\\$&")}"`;
    const init = (signal: AbortSignal): RequestInit => ({
      method: call.method,
      headers,
      signal,
      // The API never redirects. A redirect would send the same request, and the key, where the
      // caller did not name, so it is refused, not followed.
      redirect: "manual",
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
    });

    for (let attempts = 1; ; attempts++) {
      const retriesDone = attempts - 1;
      /** What an error says of the call, so a caller can settle it (spec section 1.8). */
      const known = key === undefined ? { attempts } : { attempts, idempotencyKey: key };
      const again = async (failure: Failure): Promise<boolean> => {
        const decision = decideRetry({
          method: call.method,
          hasIdempotencyKey: key !== undefined,
          retriesDone,
          maxRetries,
          maxWaitMs,
          failure,
        });
        if (!decision.retry) return false;
        await sleep(decision.waitMs);
        return true;
      };

      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, timeoutMs);
      let res: Response;
      let text = "";
      let tooBig = false;
      try {
        res = await doFetch(url, init(controller.signal));
        if (!isRedirect(res)) {
          const declared = Number(res.headers.get("Content-Length") ?? "0");
          if (declared > MAX_ANSWER_CHARS) {
            void res.body?.cancel();
            tooBig = true;
          } else {
            text = await res.text();
            tooBig = text.length > MAX_ANSWER_CHARS;
          }
        }
      } catch {
        const timedOut = controller.signal.aborted;
        if (await again({ kind: "network" })) continue;
        throw new LevyrailNetworkError({
          timedOut,
          // Any request that changes state may have been done, key or not (hard rule 5).
          outcomeUnknown: call.method !== "GET",
          ...known,
        });
      } finally {
        clearTimeout(timer);
      }
      if (isRedirect(res))
        throw new LevyrailError({
          status: res.status,
          code: "unexpected_redirect",
          retryable: false,
          ...known,
        });
      // A gateway's answer that is not the API's: for a request that changes state, it may be done.
      const unknownIfDone = call.method !== "GET" && res.status >= 500;
      if (tooBig)
        throw new LevyrailError({
          status: res.status,
          code: "invalid_response",
          retryable: false,
          outcomeUnknown: unknownIfDone,
          ...known,
        });

      let json: unknown;
      let parsed = true;
      try {
        json = text === "" ? undefined : JSON.parse(text);
      } catch {
        parsed = false;
      }
      if (res.ok) {
        if (!parsed)
          throw new LevyrailError({
            status: res.status,
            code: "invalid_response",
            retryable: false,
            ...known,
          });
        return json as T;
      }

      const asked = parseRetryAfter(res.headers.get("Retry-After"), now());
      const retryAfterSeconds =
        asked !== undefined && "seconds" in asked ? asked.seconds : undefined;
      const after = retryAfterSeconds === undefined ? {} : { retryAfterSeconds };
      const unreadable =
        asked !== undefined && "unreadable" in asked ? { retryAfterUnreadable: true } : {};
      if (isRecord(json) && typeof json.code === "string") {
        const retryable = json.retryable === true;
        if (await again({ kind: "problem", retryable, ...after, ...unreadable })) continue;
        const errors = fieldErrors(json.errors);
        throw new LevyrailError({
          status: res.status,
          code: json.code,
          retryable,
          ...known,
          ...(typeof json.title === "string" ? { title: json.title } : {}),
          ...(typeof json.detail === "string" ? { detail: json.detail } : {}),
          ...(typeof json.remediation === "string" ? { remediation: json.remediation } : {}),
          ...(errors === undefined ? {} : { errors }),
          ...after,
        });
      }
      if (await again({ kind: "http", status: res.status, ...after, ...unreadable })) continue;
      throw new LevyrailError({
        status: res.status,
        code: "unknown",
        retryable: false,
        outcomeUnknown: unknownIfDone,
        ...known,
        ...after,
      });
    }
  }

  return {
    actions: {
      /** Propose an action (delegated, generic; spec §4.1). The SDK makes the `Idempotency-Key`. */
      propose: (body: Schemas["ProposeGenericActionRequest"], options?: CallOptions) =>
        send<Schemas["ProposeGenericActionResponse"]>({
          method: "POST",
          path: "/v1/actions",
          body,
          creates: true,
          ...(options === undefined ? {} : { options }),
        }),
      get: (actionId: string) =>
        send<Schemas["ActionStatusResponse"]>({
          method: "GET",
          path: "/v1/actions/{id}",
          id: actionId,
        }),
      list: (query: ActionListQuery = {}) =>
        send<Schemas["ListActionsResponse"]>({ method: "GET", path: "/v1/actions", query }),
      /** Every page of `list`, following `next_cursor`. */
      async *listAll(query: Omit<ActionListQuery, "cursor"> = {}) {
        const followed = new Set<string>();
        let cursor: string | undefined;
        do {
          const page: Schemas["ListActionsResponse"] = await send({
            method: "GET",
            path: "/v1/actions",
            query: { ...query, ...(cursor === undefined ? {} : { cursor }) },
          });
          yield* page.data;
          cursor = page.next_cursor ?? undefined;
          // An empty cursor, or one already followed, would loop for ever: the server is wrong.
          if (cursor !== undefined) {
            if (cursor === "" || followed.has(cursor))
              throw new LevyrailError({
                status: 200,
                code: "invalid_response",
                retryable: false,
                attempts: 1,
              });
            followed.add(cursor);
          }
        } while (cursor !== undefined);
      },
      receipt: (actionId: string) =>
        send<Schemas["ActionReceipt"]>({
          method: "GET",
          path: "/v1/actions/{id}/receipt",
          id: actionId,
        }),
      /** No `Idempotency-Key` (cancel is idempotent by its action): so no automatic resend. */
      cancel: (actionId: string, body?: Schemas["CancelActionRequest"]) =>
        send<Schemas["CancelActionResponse"]>({
          method: "POST",
          path: "/v1/actions/{id}/cancel",
          id: actionId,
          ...(body === undefined ? {} : { body }),
        }),
      /** A human key. Approve or reject the snapshot hash the approver was shown. */
      decide: (actionId: string, body: Schemas["DecisionRequest"]) =>
        send<Schemas["DecisionResponse"]>({
          method: "POST",
          path: "/v1/approvals/{id}/decision",
          id: actionId,
          body,
        }),
      /** Permission to execute: one token per action, ever (spec §4.2). */
      issueExecutionToken: (
        actionId: string,
        body?: Schemas["ExecutionTokenRequest"],
        options?: CallOptions,
      ) =>
        send<Schemas["ExecutionTokenResponse"]>({
          method: "POST",
          path: "/v1/actions/{id}/execution-token",
          id: actionId,
          ...(body === undefined ? {} : { body }),
          creates: true,
          ...(options === undefined ? {} : { options }),
        }),
      /** What happened, by the execution token (spec §4.3). A timeout is settled by reading, not by repeating the work. */
      reportResult: (
        actionId: string,
        body: Schemas["ReportResultRequest"],
        options?: CallOptions,
      ) =>
        send<Schemas["ReportResultResponse"]>({
          method: "POST",
          path: "/v1/actions/{id}/result",
          id: actionId,
          body,
          creates: true,
          ...(options === undefined ? {} : { options }),
        }),
      /** A human key settles an `UNKNOWN` outcome (spec §4.7). */
      resolveUnknown: (actionId: string, body: Schemas["ResolveUnknownRequest"]) =>
        send<Schemas["ResolveUnknownResponse"]>({
          method: "POST",
          path: "/v1/actions/{id}/resolution",
          id: actionId,
          body,
        }),
    },
    budget: {
      get: (query: { readonly currency?: string } = {}) =>
        send<Schemas["BudgetStatus"]>({ method: "GET", path: "/v1/budget", query }),
    },
    policy: {
      get: () => send<Schemas["PolicyVersion"]>({ method: "GET", path: "/v1/policy" }),
      /** A human key with `policies:write`. */
      publish: (body: Schemas["PublishPolicyRequest"]) =>
        send<Schemas["PublishPolicyResponse"]>({
          method: "POST",
          path: "/v1/policy/versions",
          body,
        }),
    },
    killSwitch: {
      get: () => send<Schemas["KillSwitchStatus"]>({ method: "GET", path: "/v1/kill-switch" }),
      /** A human key with `kill_switch:write`. */
      set: (body: Schemas["SetKillSwitchRequest"]) =>
        send<Schemas["KillSwitchRecord"]>({ method: "POST", path: "/v1/kill-switch", body }),
    },
    usage: {
      get: () => send<Schemas["UsageResponse"]>({ method: "GET", path: "/v1/usage" }),
    },
  };
}

export type LevyrailClient = ReturnType<typeof createClient>;

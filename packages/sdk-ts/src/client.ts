import { LevyrailError, LevyrailNetworkError, type FieldError } from "./errors.js";
import type { components } from "./generated/openapi.js";
import { decideRetry, type Failure } from "./retry.js";

/** The schemas of the public OpenAPI document (docs/api-spec-v1.md), by name. */
export type Schemas = components["schemas"];

export interface ClientOptions {
  /** An agent key or a human key (`lr_test_…`, `lr_live_…`). It is sent as `Authorization: Bearer`. */
  readonly apiKey: string;
  readonly baseUrl?: string;
  /** Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Retries after the first attempt (spec §1.8 says when one is allowed). Default 2. */
  readonly maxRetries?: number;
  /** The longest wait before one retry; a longer `Retry-After` is the caller's to handle. Default 10 s. */
  readonly maxWaitMs?: number;
  /** Per attempt. Default 30 s. */
  readonly timeoutMs?: number;
  /** For tests. */
  readonly sleep?: (ms: number) => Promise<void>;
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
}

const DEFAULT_BASE_URL = "https://api.levyrail.com";
const KEY_PATTERN = /^[\x21-\x7E]+$/;
const IDEMPOTENCY_KEY_PATTERN = /^[\x20-\x7E]{1,255}$/;

const seconds = (header: string | null): number | undefined => {
  if (header === null || !/^[0-9]{1,9}$/.test(header.trim())) return undefined;
  return Number(header.trim());
};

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

export function createClient(options: ClientOptions) {
  if (!KEY_PATTERN.test(options.apiKey))
    throw new TypeError("apiKey must be a non-empty string of printable characters, no spaces");
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const maxRetries = options.maxRetries ?? 2;
  const maxWaitMs = options.maxWaitMs ?? 10_000;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const newKey = options.newIdempotencyKey ?? (() => crypto.randomUUID());

  async function send<T>(call: Call): Promise<T> {
    const key = call.creates === true ? (call.options?.idempotencyKey ?? newKey()) : undefined;
    if (key !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(key))
      throw new TypeError("idempotencyKey must be 1 to 255 printable ASCII characters");
    const query = Object.entries(call.query ?? {})
      .filter(
        (e): e is [string, string | number] => typeof e[1] === "string" || typeof e[1] === "number",
      )
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join("&");
    const url = `${baseUrl}${call.path}${query === "" ? "" : `?${query}`}`;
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
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
    });

    for (let attempts = 1; ; attempts++) {
      const retriesDone = attempts - 1;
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
      let text: string;
      try {
        res = await doFetch(url, init(controller.signal));
        text = await res.text();
      } catch {
        const timedOut = controller.signal.aborted;
        if (await again({ kind: "network" })) continue;
        throw new LevyrailNetworkError({
          timedOut,
          outcomeUnknown: call.method !== "GET" && key === undefined,
          attempts,
        });
      } finally {
        clearTimeout(timer);
      }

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
            attempts,
          });
        return json as T;
      }

      const retryAfterSeconds = seconds(res.headers.get("Retry-After"));
      const after = retryAfterSeconds === undefined ? {} : { retryAfterSeconds };
      if (isRecord(json) && typeof json.code === "string") {
        const retryable = json.retryable === true;
        if (await again({ kind: "problem", retryable, ...after })) continue;
        const errors = fieldErrors(json.errors);
        throw new LevyrailError({
          status: res.status,
          code: json.code,
          retryable,
          attempts,
          ...(typeof json.title === "string" ? { title: json.title } : {}),
          ...(typeof json.detail === "string" ? { detail: json.detail } : {}),
          ...(typeof json.remediation === "string" ? { remediation: json.remediation } : {}),
          ...(errors === undefined ? {} : { errors }),
          ...after,
        });
      }
      if (await again({ kind: "http", status: res.status, ...after })) continue;
      throw new LevyrailError({
        status: res.status,
        code: "unknown",
        retryable: false,
        attempts,
        ...after,
      });
    }
  }

  const id = (value: string) => encodeURIComponent(value);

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
          path: `/v1/actions/${id(actionId)}`,
        }),
      list: (query: ActionListQuery = {}) =>
        send<Schemas["ListActionsResponse"]>({ method: "GET", path: "/v1/actions", query }),
      /** Every page of `list`, following `next_cursor`. */
      async *listAll(query: Omit<ActionListQuery, "cursor"> = {}) {
        let cursor: string | undefined;
        do {
          const page: Schemas["ListActionsResponse"] = await send({
            method: "GET",
            path: "/v1/actions",
            query: { ...query, ...(cursor === undefined ? {} : { cursor }) },
          });
          yield* page.data;
          cursor = page.next_cursor ?? undefined;
        } while (cursor !== undefined);
      },
      receipt: (actionId: string) =>
        send<Schemas["ActionReceipt"]>({
          method: "GET",
          path: `/v1/actions/${id(actionId)}/receipt`,
        }),
      /** No `Idempotency-Key` (cancel is idempotent by its action): so no automatic resend. */
      cancel: (actionId: string, body?: Schemas["CancelActionRequest"]) =>
        send<Schemas["CancelActionResponse"]>({
          method: "POST",
          path: `/v1/actions/${id(actionId)}/cancel`,
          ...(body === undefined ? {} : { body }),
        }),
      /** A human key. Approve or reject the snapshot hash the approver was shown. */
      decide: (actionId: string, body: Schemas["DecisionRequest"]) =>
        send<Schemas["DecisionResponse"]>({
          method: "POST",
          path: `/v1/approvals/${id(actionId)}/decision`,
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
          path: `/v1/actions/${id(actionId)}/execution-token`,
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
          path: `/v1/actions/${id(actionId)}/result`,
          body,
          creates: true,
          ...(options === undefined ? {} : { options }),
        }),
      /** A human key settles an `UNKNOWN` outcome (spec §4.7). */
      resolveUnknown: (actionId: string, body: Schemas["ResolveUnknownRequest"]) =>
        send<Schemas["ResolveUnknownResponse"]>({
          method: "POST",
          path: `/v1/actions/${id(actionId)}/resolution`,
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

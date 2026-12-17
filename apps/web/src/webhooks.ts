/**
 * Outbound webhooks, the endpoints (ADR-028 §2.1, §2.6; api-spec §4.19), session only:
 * - `GET /v1/webhooks/endpoints` lists the org's endpoints, newest first. The URL is whole for an
 *   admin or an owner, the scheme and host only for anyone else (the server decides).
 * - `POST /v1/webhooks/endpoints/{id}/state { active }` switches one on or off; nothing else of an
 *   endpoint ever changes.
 * Answers are read as C3's contract (`packages/contracts/src/api/webhook-endpoints.ts`); an answer
 * of another shape is `ApiProblem` 200 `invalid_response` and nothing is shown from it. No org id is
 * ever sent: the org is the session's (hard rule 2).
 */
import { ApiProblem, type ApiClient } from "./api.js";
import type { components, paths } from "./generated/openapi.js";
import { fillPath } from "./levyrail-api.js";

export type WebhookEndpoint = components["schemas"]["WebhookEndpoint"];
export type WebhookEventType = Exclude<WebhookEndpoint["event_types"][number], "*">;

export const WEBHOOKS_PATH = "/settings/webhooks";

/**
 * The routes are `planned` (api-spec §4.19): the screen, its link and its title exist only when
 * the build flag `VITE_WEBHOOKS` is "1", so the routes are never asked while it is off. Read on
 * each call, not at import.
 */
export const webhooksOn = (): boolean => import.meta.env.VITE_WEBHOOKS === "1";

/** The closed set of ADR-028 §2.2, in the order the page shows it, each in words. */
export const WEBHOOK_EVENTS: readonly (readonly [WebhookEventType, string])[] = [
  ["action.approval_requested", "An action waits for a person"],
  ["action.authorization", "An action was approved, refused or denied"],
  ["action.execution", "An action ran (or its outcome is unknown)"],
  ["action.verification", "An action's outcome was checked"],
  ["action.verification_mismatch", "A check did not match what was reported"],
  ["kill_switch.changed", "The kill switch was turned on or off"],
];

/** The create answer: the endpoint and its signing secret, shown this once (ADR-028 §2.4). */
export interface CreatedEndpoint {
  readonly endpoint: WebhookEndpoint;
  readonly secret: string;
}

export interface WebhooksApi {
  listWebhookEndpoints: () => Promise<readonly WebhookEndpoint[]>;
  /** Not idempotent (no `Idempotency-Key`, spec §1.6): one request, never resent (hard rule 5). */
  createWebhookEndpoint: (
    url: string,
    eventTypes: readonly WebhookEventType[],
  ) => Promise<CreatedEndpoint>;
  setWebhookEndpointActive: (id: string, active: boolean) => Promise<WebhookEndpoint>;
}

/** A path that must exist in the OpenAPI document. */
const route = <P extends keyof paths>(path: P): P => path;

const unreadable = () => new ApiProblem({ status: 200, code: "invalid_response" });

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

/** Only these keys, each present (a `.strict()` object of zod). */
const hasExactly = (x: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(x).length === keys.length && keys.every((k) => Object.hasOwn(x, k));

// The UUID of zod's `z.uuid()`, as `Uuid` of the contract.
const UUID =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
/** `whsec_` and 32 bytes in base64, canonical last character (contract `WebhookSecret`). */
const SECRET = /^whsec_[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;

export function isWebhookEndpoint(x: unknown): x is WebhookEndpoint {
  if (!isObject(x)) return false;
  if (!hasExactly(x, ["id", "url", "event_types", "active", "disabled_reason", "created_at"]))
    return false;
  const { id, url, event_types: types, active, disabled_reason: why, created_at: at } = x;
  return (
    typeof id === "string" &&
    UUID.test(id) &&
    typeof url === "string" &&
    url.length > 0 &&
    url.length <= 2048 &&
    Array.isArray(types) &&
    // An open set (spec §1.9): a type this page does not know is shown as it is, never refused.
    types.every((t) => typeof t === "string" && t.length > 0) &&
    typeof active === "boolean" &&
    (why === null || why === "person" || why === "failing") &&
    // An endpoint that is on has no reason to be off.
    (!active || why === null) &&
    typeof at === "string" &&
    INSTANT.test(at)
  );
}

function readList(x: unknown): readonly WebhookEndpoint[] {
  if (!isObject(x) || !hasExactly(x, ["endpoints"]) || !Array.isArray(x["endpoints"]))
    throw unreadable();
  const list: unknown[] = x["endpoints"];
  if (!list.every(isWebhookEndpoint)) throw unreadable();
  if (new Set(list.map((e) => e.id)).size !== list.length) throw unreadable();
  return list;
}

export function createWebhooksApi(client: ApiClient): WebhooksApi {
  return {
    listWebhookEndpoints: async () =>
      readList(await client.request<unknown>("GET", route("/v1/webhooks/endpoints"))),
    createWebhookEndpoint: async (url, eventTypes) => {
      const answer = await client.request<unknown>("POST", route("/v1/webhooks/endpoints"), {
        url,
        event_types: eventTypes,
      });
      // A 2xx the page cannot read says nothing about whether the endpoint exists: unknown.
      if (
        !isObject(answer) ||
        !hasExactly(answer, ["endpoint", "secret"]) ||
        !isWebhookEndpoint(answer["endpoint"]) ||
        typeof answer["secret"] !== "string" ||
        !SECRET.test(answer["secret"])
      )
        throw unreadable();
      return { endpoint: answer["endpoint"], secret: answer["secret"] };
    },
    setWebhookEndpointActive: async (id, active) => {
      const path = fillPath(route("/v1/webhooks/endpoints/{id}/state"), { id });
      const answer = await client.request<unknown>("POST", path, { active });
      // The answer must be the endpoint asked about, in the state asked for.
      if (!isWebhookEndpoint(answer) || answer.id !== id || answer.active !== active)
        throw unreadable();
      return answer;
    },
  };
}

/** The host of an endpoint's URL as the page names it; the URL as given if it does not parse. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/*
 * Deliveries, the test and the resend (ADR-028 §2.5, §2.6; api-spec §4.19), session only:
 * - `GET /v1/webhooks/deliveries?cursor=` lists the current state of each (event, endpoint) pair,
 *   newest first, paged (spec §1.9). No body, URL or secret.
 * - `POST /v1/webhooks/endpoints/{id}/test` queues one `webhook.ping` for that endpoint: `202` the
 *   delivery, `pending`. Queued, not taken by the receiver.
 * - `POST /v1/webhooks/deliveries/{event_id}/resend { endpoint_id }` queues a `failed` or
 *   `unknown` pair once more: `202` the delivery, `pending`. Only a person does this (hard rule 5).
 */
export type WebhookDelivery = components["schemas"]["WebhookDelivery"];
export type WebhookDeliveryState = WebhookDelivery["state"];

export interface WebhookDeliveryPage {
  readonly data: readonly WebhookDelivery[];
  readonly next_cursor: string | null;
}

export interface WebhookDeliveriesApi {
  listWebhookDeliveries: (cursor: string | null) => Promise<WebhookDeliveryPage>;
  /** One request, never resent: each press appends a ping. */
  sendWebhookTest: (endpointId: string) => Promise<WebhookDelivery>;
  /** One request, never resent: the second of two is `409 delivery_not_resendable`. */
  resendWebhookDelivery: (eventId: string, endpointId: string) => Promise<WebhookDelivery>;
}

const U = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** The textual event id of ADR-028 §2.2 (contract `WebhookEventId`). */
const EVENT_ID = new RegExp(
  `^(?:(?:approval|authorization|execution|verification|mismatch|ping):${U}|kill_switch:${U}:${U})$`,
);
const CURSOR = /^[A-Za-z0-9_-]{1,512}$/;
const DELIVERY_TYPES = new Set<string>([...WEBHOOK_EVENTS.map(([t]) => t), "webhook.ping"]);
export const DELIVERY_STATES: readonly WebhookDeliveryState[] = [
  "pending",
  "claimed",
  "retry",
  "delivered",
  "failed",
  "unknown",
];
const ERRORS = new Set<string>([
  "destination_refused",
  "connect",
  "tls",
  "timeout",
  "too_large",
  "redirect",
  "http",
  "lease_lost",
  "endpoint_inactive",
  "erased",
  "other",
]);
const DELIVERY_KEYS = [
  "event_id",
  "type",
  "endpoint_id",
  "state",
  "attempt",
  "last_status",
  "error",
  "occurred_at",
  "next_attempt_at",
];

export function isWebhookDelivery(x: unknown): x is WebhookDelivery {
  if (!isObject(x) || !hasExactly(x, DELIVERY_KEYS)) return false;
  const { event_id: id, type, endpoint_id: ep, state, attempt, last_status: status } = x;
  const { error, occurred_at: at, next_attempt_at: next } = x;
  const waiting = state === "pending" || state === "retry";
  return (
    typeof id === "string" &&
    EVENT_ID.test(id) &&
    typeof type === "string" &&
    DELIVERY_TYPES.has(type) &&
    typeof ep === "string" &&
    UUID.test(ep) &&
    typeof state === "string" &&
    (DELIVERY_STATES as readonly string[]).includes(state) &&
    Number.isSafeInteger(attempt) &&
    (attempt as number) >= 0 &&
    (status === null ||
      (Number.isSafeInteger(status) && (status as number) >= 100 && (status as number) <= 599)) &&
    (error === null || (typeof error === "string" && ERRORS.has(error))) &&
    typeof at === "string" &&
    INSTANT.test(at) &&
    // Only a pending or retry delivery has a next attempt.
    (waiting ? typeof next === "string" && INSTANT.test(next) : next === null)
  );
}

function readDeliveryPage(x: unknown): WebhookDeliveryPage {
  if (!isObject(x) || !hasExactly(x, ["data", "next_cursor"]) || !Array.isArray(x["data"]))
    throw unreadable();
  const data: unknown[] = x["data"];
  const next = x["next_cursor"];
  if (!data.every(isWebhookDelivery)) throw unreadable();
  if (next !== null && (typeof next !== "string" || !CURSOR.test(next))) throw unreadable();
  return { data, next_cursor: next };
}

/** A `202` must be the pair asked about, queued (`pending`); anything else is unknown. */
function readQueued(x: unknown, endpointId: string, eventId?: string): WebhookDelivery {
  if (
    !isWebhookDelivery(x) ||
    x.endpoint_id !== endpointId ||
    x.state !== "pending" ||
    (eventId === undefined ? x.type !== "webhook.ping" : x.event_id !== eventId)
  )
    throw unreadable();
  return x;
}

export function createWebhookDeliveriesApi(client: ApiClient): WebhookDeliveriesApi {
  return {
    listWebhookDeliveries: async (cursor) => {
      const base = route("/v1/webhooks/deliveries");
      const path = cursor === null ? base : `${base}?cursor=${encodeURIComponent(cursor)}`;
      return readDeliveryPage(await client.request<unknown>("GET", path));
    },
    sendWebhookTest: async (endpointId) => {
      const path = fillPath(route("/v1/webhooks/endpoints/{id}/test"), { id: endpointId });
      return readQueued(await client.request<unknown>("POST", path), endpointId);
    },
    resendWebhookDelivery: async (eventId, endpointId) => {
      const path = fillPath(route("/v1/webhooks/deliveries/{event_id}/resend"), {
        event_id: eventId,
      });
      const answer = await client.request<unknown>("POST", path, { endpoint_id: endpointId });
      return readQueued(answer, endpointId, eventId);
    },
  };
}

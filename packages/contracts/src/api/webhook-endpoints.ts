// ADR-028 §2.1, §2.2, §2.6 (docs/api-spec-v1.md §4.19): the dashboard routes of outbound webhooks.
// Session only, a person of the org; the org comes from the session, never from a body (hard rule
// 2). An endpoint never changes except `active`; there is no route that edits or deletes one. The
// signed body a receiver gets (`levyrail.webhook.v1`) is the contract PR that follows (ADR-028 §6
// step 2), not this file.
import { z } from "zod";
import { OutRfc3339, Uuid } from "./common.js";

/**
 * The event types an endpoint may list (ADR-028 §2.2): a closed set. `*` and `webhook.ping` are
 * refused in a request: a ping is never subscribed, and a type added later must never reach an
 * endpoint that did not choose it.
 */
export const WEBHOOK_EVENT_TYPES = [
  "action.approval_requested",
  "action.authorization",
  "action.execution",
  "action.verification",
  "action.verification_mismatch",
  "kill_switch.changed",
] as const;
export const WebhookEventType = z.enum(WEBHOOK_EVENT_TYPES);
export type WebhookEventType = z.infer<typeof WebhookEventType>;

/** Every type a delivery can carry: the subscribable ones and the test ping. */
export const WebhookDeliveryType = z.enum([...WEBHOOK_EVENT_TYPES, "webhook.ping"]);
export type WebhookDeliveryType = z.infer<typeof WebhookDeliveryType>;

/**
 * The textual event id of ADR-028 §2.2: one prefix per type, a colon, the id of the row that caused
 * it (and the org id for a kill switch). No `.` and no space, as Standard Webhooks requires.
 */
export const WebhookEventId = z
  .string()
  .regex(
    /^(?:(?:approval|authorization|execution|verification|mismatch|ping):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|kill_switch:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
  );

/**
 * `POST /v1/webhooks/endpoints`. The URL's own checks (WHATWG parse, `https`, no userinfo or
 * fragment, port 443, a public host name; ADR-028 §2.1) are the route's, `400 validation_failed`
 * with `field: "url"`; the shape here bounds the raw length, and the route bounds the serialised
 * `href` it stores at the same 2048. `event_types`: one or more of the closed
 * set, each once.
 */
export const CreateWebhookEndpointRequest = z
  .object({
    url: z.string().min(1).max(2048),
    event_types: z
      .array(WebhookEventType)
      .min(1)
      .max(WEBHOOK_EVENT_TYPES.length)
      .refine((l) => new Set(l).size === l.length, { message: "each type once" }),
  })
  .strict();
export type CreateWebhookEndpointRequest = z.infer<typeof CreateWebhookEndpointRequest>;

/** `POST /v1/webhooks/endpoints/{id}/state`: on or off, and nothing else. */
export const SetWebhookEndpointStateRequest = z.object({ active: z.boolean() }).strict();
export type SetWebhookEndpointStateRequest = z.infer<typeof SetWebhookEndpointStateRequest>;

/** `POST /v1/webhooks/deliveries/{event_id}/resend`: which endpoint's delivery to send again. */
export const ResendWebhookDeliveryRequest = z.object({ endpoint_id: Uuid }).strict();
export type ResendWebhookDeliveryRequest = z.infer<typeof ResendWebhookDeliveryRequest>;

/**
 * An endpoint as a person reads it. `url` is the whole URL for `admin` and `owner`, and the scheme
 * and host only (`https://hooks.example.com`) for a `viewer` or an `approver`: the URL may hold a
 * token, so it is a secret (ADR-028 §2.1). `event_types` may hold `*` on a row written before the
 * routes (the table keeps it; no route writes it). `disabled_reason` is `null` while the endpoint is
 * on, `person` when a person switched it off, `failing` when the worker stopped it (§2.5), and
 * `null` for an endpoint that is off with no endpoint event (a row older than the routes). Never a
 * secret.
 */
export const WebhookEndpoint = z
  .object({
    id: Uuid,
    url: z.string().min(1).max(2048),
    event_types: z.array(z.enum([...WEBHOOK_EVENT_TYPES, "*"])),
    active: z.boolean(),
    disabled_reason: z.enum(["person", "failing"]).nullable(),
    created_at: OutRfc3339,
  })
  .strict()
  .refine((e) => !e.active || e.disabled_reason === null, {
    message: "an endpoint that is on has no disabled_reason",
    path: ["disabled_reason"],
  });
export type WebhookEndpoint = z.infer<typeof WebhookEndpoint>;

/** `GET /v1/webhooks/endpoints`: every row of the org (at most 50), newest first. */
export const WebhookEndpointList = z.object({ endpoints: z.array(WebhookEndpoint) }).strict();
export type WebhookEndpointList = z.infer<typeof WebhookEndpointList>;

/**
 * The signing secret: `whsec_` and 32 random bytes in base64 (ADR-028 §2.4). Returned by the
 * create answer only, this once; it is stored nowhere in clear.
 */
export const WebhookSecret = z.string().regex(/^whsec_[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/);

/** `201` of `POST /v1/webhooks/endpoints`: the endpoint and its secret. */
export const CreatedWebhookEndpoint = z
  .object({ endpoint: WebhookEndpoint, secret: WebhookSecret })
  .strict();
export type CreatedWebhookEndpoint = z.infer<typeof CreatedWebhookEndpoint>;

export const WEBHOOK_DELIVERY_STATES = [
  "pending",
  "claimed",
  "retry",
  "delivered",
  "failed",
  "unknown",
] as const;

/**
 * The error of a delivery as a person reads it: the closed codes of ADR-028 §2.5, with
 * `blocked_host`, `blocked_address` and `dns` shown as one, `destination_refused`, so the list
 * cannot be used to probe what Levyrail's resolver sees (§2.6). `other` is an error recorded before
 * the closed list; its text is never shown.
 */
export const WEBHOOK_DELIVERY_ERRORS = [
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
] as const;

/**
 * The current state of one (event, endpoint) pair: no body, no URL, no secret. `last_status` is
 * the receiver's last HTTP status, `null` when none arrived: any three-digit status, since the
 * receiver chooses it. `next_attempt_at` is set only for `pending` and `retry`; a `claimed`
 * delivery's lease time is not shown (`null`).
 */
export const WebhookDelivery = z
  .object({
    event_id: WebhookEventId,
    type: WebhookDeliveryType,
    endpoint_id: Uuid,
    state: z.enum(WEBHOOK_DELIVERY_STATES),
    attempt: z.number().int().nonnegative(),
    last_status: z.number().int().min(100).max(999).nullable(),
    error: z.enum(WEBHOOK_DELIVERY_ERRORS).nullable(),
    occurred_at: OutRfc3339,
    next_attempt_at: OutRfc3339.nullable(),
  })
  .strict()
  .refine((d) => (d.state === "pending" || d.state === "retry") === (d.next_attempt_at !== null), {
    message: "only a pending or retry delivery has a next attempt",
    path: ["next_attempt_at"],
  });
export type WebhookDelivery = z.infer<typeof WebhookDelivery>;

const Cursor = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/);

/** `GET /v1/webhooks/deliveries` query: both filters optional, paged as spec §1.9. */
export const ListWebhookDeliveriesQuery = z
  .object({
    endpoint_id: Uuid.optional(),
    state: z.enum(WEBHOOK_DELIVERY_STATES).optional(),
    limit: z
      .string()
      .regex(/^([1-9][0-9]?|100)$/)
      .optional(),
    cursor: Cursor.optional(),
  })
  .strict();
export type ListWebhookDeliveriesQuery = z.infer<typeof ListWebhookDeliveriesQuery>;

/** Newest first, by the event's `occurred_at`, then the event id and the endpoint id. */
export const WebhookDeliveryList = z
  .object({ data: z.array(WebhookDelivery), next_cursor: Cursor.nullable() })
  .strict();
export type WebhookDeliveryList = z.infer<typeof WebhookDeliveryList>;

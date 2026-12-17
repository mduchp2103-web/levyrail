// The store a webhook route reads and writes through (docs/api-spec-v1.md §4.19), and the errors it
// raises: kept apart from the routes so that the endpoint routes and the delivery routes share them.

/** One endpoint as the store hands it back: the URL in full, the secret never. */
export interface StoredWebhookEndpoint {
  readonly id: string;
  readonly url: string;
  readonly eventTypes: readonly string[];
  readonly active: boolean;
  /** `person` or `failing` while off; `null` while on, or off with no endpoint event. */
  readonly disabledReason: "person" | "failing" | null;
  readonly createdAt: Date;
}

/** A sixth active endpoint, or a 51st row (`LRO01` in the database). */
export class TooManyWebhookEndpoints extends Error {
  override readonly name = "TooManyWebhookEndpoints";
}

/** The database re-checked the caller's role and it is below admin now (a demotion since the session was read). */
export class WebhookRoleRefused extends Error {
  override readonly name = "WebhookRoleRefused";
}

/** The test of a switched-off endpoint (`P0001 endpoint_inactive` in the database). */
export class WebhookEndpointInactive extends Error {
  override readonly name = "WebhookEndpointInactive";
}

/** One (event, endpoint) pair as the database gives it: no body, no URL, no secret. */
export interface StoredWebhookDelivery {
  readonly eventId: string;
  readonly eventType: string;
  readonly endpointId: string;
  readonly state: string;
  readonly attempt: number;
  readonly lastStatus: number | null;
  readonly error: string | null;
  readonly occurredAt: Date;
  readonly nextAttemptAt: Date | null;
  /** This row as the cursor of the next page, at the database's full precision. */
  readonly cursor: WebhookDeliveryCursor;
}

/** Where the next page of deliveries starts: after this row, in the list's order. */
export interface WebhookDeliveryCursor {
  /** The stored time as text in microseconds, `YYYY-MM-DDTHH:MI:SS.UUUUUUZ`: pass it back unchanged. */
  readonly at: string;
  readonly eventId: string;
  readonly endpointId: string;
}

export interface WebhookStore {
  /** Every row of the org, newest first. */
  list(orgId: string): Promise<readonly StoredWebhookEndpoint[]>;
  /**
   * Store the endpoint and its secret, the secret in the vault and the endpoint with its `created`
   * event in one transaction. Throws `TooManyWebhookEndpoints` (or `WebhookRoleRefused`) and writes nothing.
   */
  create(
    orgId: string,
    userId: string,
    url: string,
    eventTypes: readonly string[],
  ): Promise<{ readonly endpoint: StoredWebhookEndpoint; readonly secret: string }>;
  /**
   * Switch an endpoint on or off, logged with `userId`. `null` when the org has no such endpoint
   * (another org's id is the same answer). Throws `TooManyWebhookEndpoints` when switching a sixth on.
   */
  setActive(
    orgId: string,
    userId: string,
    id: string,
    active: boolean,
  ): Promise<StoredWebhookEndpoint | null>;
}

/** The deliveries half of the store: the list, "send a test" and a person's resend. */
export interface WebhookDeliveryStore {
  /** `limit` rows of the org's deliveries after `after`, newest first (the caller asks for one more). */
  deliveries(
    orgId: string,
    q: {
      readonly endpointId: string | null;
      readonly state: string | null;
      readonly limit: number;
      readonly after: WebhookDeliveryCursor | null;
    },
  ): Promise<readonly StoredWebhookDelivery[]>;
  /**
   * Queue one `webhook.ping` for the endpoint and return its pending delivery. `null` when the org
   * has no such endpoint. Throws `WebhookEndpointInactive` or `WebhookRoleRefused`.
   */
  ping(orgId: string, userId: string, endpointId: string): Promise<StoredWebhookDelivery | null>;
  /**
   * Queue the pair once more. `null` when the org has no delivery of that pair, `"not_resendable"`
   * when its current state is not `failed` or `unknown` (or another press won). Throws
   * `WebhookRoleRefused`.
   */
  resend(
    orgId: string,
    userId: string,
    eventId: string,
    endpointId: string,
  ): Promise<StoredWebhookDelivery | "not_resendable" | null>;
}

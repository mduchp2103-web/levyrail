import { randomBytes } from "node:crypto";
import { signWebhook, uuidv7 } from "@levyrail/contracts";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import type { Kek } from "../pii/crypto.js";
import { readPii, storePii } from "../pii/vault.js";
import { type DeliveryError, outboxDeliveries, outboxEvents, webhookEndpoints } from "../schema.js";
import { withOrg } from "../tenancy.js";
import { webhookBodyText } from "./webhook-body.js";

/** A CloudEvent as stored: JSON with at least `id` and `type`. */
export interface OutboxEvent {
  readonly id: string;
  readonly type: string;
  readonly [attribute: string]: unknown;
}

/** Keys that mean personal data. Outgoing events carry ids, never these. */
const PERSONAL_KEYS = new Set([
  "display_name",
  "trader_name",
  "trader_address",
  "billing_address",
  "street_address",
  "email",
  "phone",
  "first_name",
  "last_name",
  "full_name",
]);

function assertNoPersonalData(value: unknown, path = "event"): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => {
      assertNoPersonalData(v, `${path}[${String(i)}]`);
    });
  } else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      if (PERSONAL_KEYS.has(k.toLowerCase())) {
        throw new RangeError(`${path}.${k}: outgoing events must not contain personal data`);
      }
      assertNoPersonalData(v, `${path}.${k}`);
    }
  }
}

export interface RegisteredEndpoint {
  readonly id: string;
  /** `whsec_…`, shown once; the vault keeps it encrypted. */
  readonly secret: string;
}

/**
 * Registers an https endpoint with a fresh Standard Webhooks secret, for `userId`, a user of the
 * org (ADR-028 §2.5). The secret goes to the vault under `webhook:<id>`, then
 * `create_webhook_endpoint()` stores the endpoint and its `created` event under the org's caps.
 * Run it inside one transaction (`withOrg`), so a refusal leaves no secret behind.
 */
export async function registerWebhookEndpoint(
  db: Db,
  kek: Kek,
  orgId: string,
  url: string,
  eventTypes: readonly string[],
  userId: string,
): Promise<RegisteredEndpoint> {
  if (!/^https:\/\/\S+$/.test(url)) throw new RangeError("webhook url must be https");
  if (eventTypes.length === 0) throw new RangeError("at least one event type");
  const id = uuidv7();
  const secret = `whsec_${randomBytes(32).toString("base64")}`;
  const secretPiiId = await storePii(db, kek, orgId, `webhook:${id}`, "webhook_secret", secret);
  await db.execute(
    sql`select create_webhook_endpoint(${id}::uuid, ${orgId}::uuid, ${userId}::uuid, ${url}, array(select jsonb_array_elements_text(${JSON.stringify(eventTypes)}::jsonb)), ${secretPiiId}::uuid)`,
  );
  return { id, secret };
}

/**
 * Turns an endpoint on or off for `userId`, a user of its org (logged with the database's time).
 * Returns false if it was already in that state. A sixth active endpoint is refused (`LRO01`).
 */
export async function setWebhookEndpointActive(
  db: Db,
  endpointId: string,
  userId: string,
  active: boolean,
): Promise<boolean> {
  const result: unknown = await db.execute(
    sql`select set_webhook_endpoint_active(${endpointId}::uuid, ${userId}::uuid, ${active}) as changed`,
  );
  return (result as { rows: { changed: boolean }[] }).rows[0]?.changed === true;
}

/**
 * "Send a test" (ADR-028 §2.6) for `userId`, an admin or owner of the endpoint's org: one
 * `webhook.ping` event and exactly one pending delivery, to this endpoint only. Returns the event
 * id (`ping:<uuid>`). A switched-off endpoint raises P0001 `endpoint_inactive`; another org's or an
 * unknown endpoint P0002; a lower role 42501. Run it in a READ COMMITTED transaction.
 */
export async function sendWebhookPing(db: Db, endpointId: string, userId: string): Promise<string> {
  const result: unknown = await db.execute(
    sql`select send_webhook_ping(${endpointId}::uuid, ${userId}::uuid) as id`,
  );
  const id = (result as { rows: { id: string }[] }).rows[0]?.id;
  if (id === undefined) throw new Error("send_webhook_ping returned no row");
  return id;
}

/**
 * A person's resend (ADR-028 §2.5): one new `pending` row for the pair when its current state is
 * `failed` or `unknown` (`resent`), else `not_resendable`; of two concurrent presses one resends.
 * A pair with no delivery row, or of another org, raises P0002. Run it in a READ COMMITTED
 * transaction.
 */
export async function resendWebhookDelivery(
  db: Db,
  eventId: string,
  endpointId: string,
  userId: string,
): Promise<"resent" | "not_resendable"> {
  const result: unknown = await db.execute(
    sql`select resend_webhook_delivery(${eventId}, ${endpointId}::uuid, ${userId}::uuid) as r`,
  );
  const r = (result as { rows: { r: string }[] }).rows[0]?.r;
  if (r !== "resent" && r !== "not_resendable")
    throw new Error("resend_webhook_delivery: no answer");
  return r;
}

/** The current state of one (event, endpoint) pair, as the deliveries list shows it (§2.6). */
export interface WebhookDeliveryState {
  readonly eventId: string;
  readonly eventType: string;
  readonly endpointId: string;
  readonly state: string;
  readonly attempt: number;
  readonly lastStatus: number | null;
  /** Closed; `blocked_host`, `blocked_address` and `dns` come back as `destination_refused`. */
  readonly error: string | null;
  /** For display (milliseconds). Page with `cursor`, never with this. */
  readonly occurredAt: Date;
  readonly nextAttemptAt: Date | null;
  /** This row as the cursor of the next page, its time at the database's full precision. */
  readonly cursor: WebhookDeliveryCursor;
}

/**
 * The cursor of the next page: the last row's time, event id and endpoint id. `at` is the
 * stored time as text in microseconds (a `Date` would floor it to the millisecond and skip a row
 * stored less than a millisecond before the last one); pass it back unchanged.
 */
export interface WebhookDeliveryCursor {
  readonly at: string;
  readonly eventId: string;
  readonly endpointId: string;
}

/**
 * The deliveries list of the session's org (call inside `withOrg`): the current row of each pair,
 * newest first, filtered by endpoint and state, `limit` (1 to 100) rows after `after`.
 */
export async function webhookDeliveryStates(
  db: Db,
  q: {
    readonly endpointId?: string | null;
    readonly state?: string | null;
    readonly limit: number;
    readonly after?: WebhookDeliveryCursor | null;
  },
): Promise<WebhookDeliveryState[]> {
  const a = q.after ?? null;
  const result: unknown = await db.execute(
    sql`select s.*, to_char(s.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at
          from webhook_delivery_states(${q.endpointId ?? null}::uuid, ${q.state ?? null},
          ${q.limit}::int, ${a?.at ?? null}::timestamptz, ${a?.eventId ?? null},
          ${a?.endpointId ?? null}::uuid) s`,
  );
  type Row = {
    event_id: string;
    event_type: string;
    endpoint_id: string;
    state: string;
    attempt: number;
    last_status: number | null;
    error: string | null;
    occurred_at: Date | string;
    next_attempt_at: Date | string | null;
    at: string;
  };
  return (result as { rows: Row[] }).rows.map((r) => ({
    eventId: r.event_id,
    eventType: r.event_type,
    endpointId: r.endpoint_id,
    state: r.state,
    attempt: r.attempt,
    lastStatus: r.last_status,
    error: r.error,
    occurredAt: new Date(r.occurred_at),
    nextAttemptAt: r.next_attempt_at === null ? null : new Date(r.next_attempt_at),
    cursor: { at: r.at, eventId: r.event_id, endpointId: r.endpoint_id },
  }));
}

/**
 * Outbox: stores the event and one pending delivery per active endpoint of the org whose
 * `event_types` lists the type exactly. Call inside the transaction that made the change, so the
 * event exists if and only if the change does. Only when someone listens (ADR-028 §2.2, AC-E1): with
 * no such endpoint nothing is stored and the result is `queued` with no deliveries, as the ledger
 * trigger (0144) does. A `*` in an old row matches nothing, so a new type never reaches an endpoint
 * that did not ask for it. The same event id again is `duplicate`.
 */
export async function enqueueEvent(
  db: Db,
  orgId: string,
  event: OutboxEvent,
  now: Date = new Date(),
): Promise<{ status: "queued" | "duplicate"; deliveries: number }> {
  if (typeof event.id !== "string" || typeof event.type !== "string") {
    throw new RangeError("an event needs a string id and type");
  }
  assertNoPersonalData(event);
  const targets = await db
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints)
    .where(
      and(
        eq(webhookEndpoints.orgId, orgId),
        eq(webhookEndpoints.active, true),
        sql`${event.type} = any(${webhookEndpoints.eventTypes})`,
      ),
    );
  if (targets.length === 0) return { status: "queued", deliveries: 0 };
  const [row] = await db
    .insert(outboxEvents)
    .values({ orgId, event, createdAt: now })
    .onConflictDoNothing()
    .returning({ id: outboxEvents.id });
  if (row === undefined) return { status: "duplicate", deliveries: 0 };
  await db.insert(outboxDeliveries).values(
    targets.map((t) => ({
      orgId,
      outboxEventId: row.id,
      endpointId: t.id,
      seq: 0,
      attempt: 0,
      status: "pending",
      nextAttemptAt: now,
    })),
  );
  return { status: "queued", deliveries: targets.length };
}

export interface ClaimedDelivery {
  readonly deliveryId: string;
  readonly orgId: string;
  readonly outboxEventId: string;
  readonly endpointId: string;
  readonly seq: number;
  readonly attempt: number;
}

/**
 * Takes up to `limit` due deliveries across orgs (ADR-028 §2.5), so several workers never send the
 * same one. Each claim is a new `claimed` row, committed before the request is made, and it is the
 * record of the attempt: a claim whose lease (120 seconds, fixed in the function and not an
 * argument) has ended is closed `unknown` / `lease_lost` and never claimed again. At most 20
 * deliveries of one org are in flight; a delivery of an inactive endpoint is closed `failed` /
 * `endpoint_inactive` with no request. Run it in a READ COMMITTED transaction (the default).
 */
export async function claimDueDeliveries(db: Db, limit: number): Promise<ClaimedDelivery[]> {
  return claimRows(await db.execute(sql`select * from claim_due_deliveries(${limit}::int)`));
}

/**
 * The same claim at a time the caller names. The function behind it has no grant for the runtime
 * roles (a worker's clock must not decide who is late), so only the owner can call it: tests,
 * to move the clock.
 */
export async function claimDueDeliveriesAt(
  db: Db,
  limit: number,
  now: Date,
): Promise<ClaimedDelivery[]> {
  return claimRows(
    await db.execute(
      sql`select * from claim_due_deliveries_at(${limit}::int, ${now.toISOString()}::timestamptz)`,
    ),
  );
}

const claimRows = (result: unknown): ClaimedDelivery[] =>
  (
    result as {
      rows: {
        delivery_id: string;
        org_id: string;
        outbox_event_id: string;
        endpoint_id: string;
        seq: number;
        attempt: number;
      }[];
    }
  ).rows.map((r) => ({
    deliveryId: r.delivery_id,
    orgId: r.org_id,
    outboxEventId: r.outbox_event_id,
    endpointId: r.endpoint_id,
    seq: r.seq,
    attempt: r.attempt,
  }));

/** First retry after 30 s, then doubling: 30 s, 1 min, 2 min, … */
export const RETRY_BASE_SECONDS = 30;
/** Retries stop when the next one would fall more than 24 hours after the event was created. */
export const RETRY_WINDOW_MS = 24 * 3_600_000;

/** Seconds to wait after the failure of attempt `attempt` (1, 2, 3, …). */
export const retryDelaySeconds = (attempt: number): number =>
  RETRY_BASE_SECONDS * 2 ** (attempt - 1);

export interface WebhookRequest {
  readonly url: string;
  /** `webhook-id`, `webhook-timestamp` and `webhook-signature`, and nothing else (§2.4). */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/**
 * What the bounded sender (`boundedPostWebhook`, ADR-028 §2.5a) tells, as a structure of its own so
 * this package does not depend on the network package: a final status, or a failure named with a
 * closed code and the one fact that matters for rule 5, whether the request left. No URL, no
 * address and no body of the receiver is in it.
 */
export type WebhookSendResult =
  | {
      readonly kind: "response";
      readonly status: number;
      /** The `Retry-After` header as the receiver sent it, or null. */
      readonly retryAfter: string | null;
    }
  | {
      readonly kind: "error";
      readonly error: "blocked_host" | "blocked_address" | "dns" | "connect" | "tls" | "timeout";
      /** True once the request left (the TLS handshake completed). */
      readonly requestSent: boolean;
    };
export type SendWebhook = (req: WebhookRequest) => Promise<WebhookSendResult>;

/** `delivered` and `failed` end a delivery; `retry` is due again; `unknown` is never sent again. */
export type DeliveryOutcome = "delivered" | "retry" | "failed" | "unknown" | "already_closed";

/** What one answer of the sender means (ADR-028 §2.5), before the 24-hour bound is applied. */
export interface DeliveryVerdict {
  readonly status: "delivered" | "retry" | "failed" | "unknown";
  readonly statusCode: number | null;
  readonly error: DeliveryError | null;
  /** Seconds the receiver asked to wait (`Retry-After`), only with `retry`; null otherwise. */
  readonly retryAfterSeconds: number | null;
}

/** A `Retry-After` as whole seconds (a number of seconds or an HTTP date), or null if unreadable. */
export function parseRetryAfter(value: string | null, now: Date): number | null {
  if (value === null) return null;
  const v = value.trim();
  if (/^[0-9]{1,9}$/.test(v)) return Number(v);
  const at = Date.parse(v);
  if (!Number.isFinite(at) || !/[A-Za-z]{3}/.test(v)) return null;
  return Math.max(0, Math.ceil((at - now.getTime()) / 1000));
}

/**
 * The four outcomes of ADR-028 §2.5. A `2xx` is `delivered`. A known failure (the request never
 * left; `408`, `429`; `503` with a `Retry-After`) is `retry`. Any other `4xx` and a `3xx` are
 * `failed` at once. Anything else after the request left (a timeout, a reset, any other `5xx`,
 * `500`, `502` and `504` included) is `unknown`, and nothing sends it again by itself (rule 5).
 */
export function classifyDelivery(r: WebhookSendResult, now: Date): DeliveryVerdict {
  if (r.kind === "error") {
    if (!r.requestSent)
      return { status: "retry", statusCode: null, error: r.error, retryAfterSeconds: null };
    return { status: "unknown", statusCode: null, error: r.error, retryAfterSeconds: null };
  }
  const s = r.status;
  if (s >= 200 && s < 300)
    return { status: "delivered", statusCode: s, error: null, retryAfterSeconds: null };
  // A 503 is a known failure only with a `Retry-After` that can be read (rule 5): an empty or
  // unreadable value proves nothing, so that answer stays `unknown`.
  if (s === 408 || s === 429 || (s === 503 && parseRetryAfter(r.retryAfter, now) !== null))
    return {
      status: "retry",
      statusCode: s,
      error: "http",
      retryAfterSeconds: parseRetryAfter(r.retryAfter, now),
    };
  if (s >= 300 && s < 400)
    return { status: "failed", statusCode: s, error: "redirect", retryAfterSeconds: null };
  if (s >= 400 && s < 500)
    return { status: "failed", statusCode: s, error: "http", retryAfterSeconds: null };
  return { status: "unknown", statusCode: s, error: "http", retryAfterSeconds: null };
}

/** True for the unique-key violation of `(event, endpoint, seq)` and for nothing else. */
const isDuplicateClose = (e: unknown): boolean => {
  for (let x: unknown = e; x instanceof Error; x = x.cause) {
    const o = x as { code?: unknown; constraint?: unknown; constraint_name?: unknown };
    if (o.code === "23505")
      return (
        o.constraint === "outbox_deliveries_event_endpoint_seq_key" ||
        o.constraint_name === "outbox_deliveries_event_endpoint_seq_key" ||
        x.message.includes("outbox_deliveries_event_endpoint_seq_key")
      );
  }
  return false;
};

/** A `Retry-After` is honoured only up to the next step's delay (§2.5), and at least one second. */
const retryAt = (now: Date, attempt: number, retryAfterSeconds: number | null): Date => {
  const step = retryDelaySeconds(attempt);
  const wait = retryAfterSeconds === null ? step : Math.min(step, Math.max(1, retryAfterSeconds));
  return new Date(now.getTime() + wait * 1000);
};

/**
 * Sends one claimed delivery (the `claimed` row is already committed, rule 5), signed with Standard
 * Webhooks (`webhook-id` = the event id, the same on every try, so the receiver can drop repeats),
 * and appends the result at the next `seq`. Before it sends, it reads the event, the endpoint and
 * the secret; an endpoint that is no longer active (or an event erased since) closes the delivery
 * `failed` / `endpoint_inactive` with no request, and a failure before the sender is called closes
 * it `retry`. If the lease ended meanwhile, the claim function closed the row first: the insert
 * then hits the unique `(event, endpoint, seq)` key and the outcome is dropped (`already_closed`),
 * with no crash and no retry.
 *
 * `appOrigin` (ADR-028 §2.3, AC-B2): the dashboard origin the worker is configured with, or `null`
 * when it has none. When it is given the body is the contract's (`webhookBodyText`): a type that
 * needs `receipt_url` and has no origin, an origin that is not `https://host`, or a stored event that
 * is not a body of v1 closes the delivery `retry` and nothing is sent. (The worker does not claim
 * without a valid origin, so a missing one never runs a delivery out of its 24 hours and never
 * counts toward switching an endpoint off.)
 */
export async function deliver(
  db: Db,
  kek: Kek,
  claim: ClaimedDelivery,
  send: SendWebhook,
  clock: Date | (() => Date) = () => new Date(),
  appOrigin?: string | null,
): Promise<DeliveryOutcome> {
  // A function is read again at each step, so the time written with the answer is the time of the
  // answer, not of the claim; a fixed Date (tests) is the same at every step.
  const read = (): Date => (typeof clock === "function" ? clock() : clock);
  const append = async (
    createdAt: Date | null,
    v: Omit<DeliveryVerdict, "retryAfterSeconds"> & { retryAfterSeconds?: number | null },
  ): Promise<DeliveryOutcome> => {
    const now = read();
    let status = v.status;
    let nextAttemptAt: Date | null = null;
    if (status === "retry") {
      const next = retryAt(now, claim.attempt, v.retryAfterSeconds ?? null);
      // A retry that would fall more than 24 hours after the event is the last one.
      if (createdAt === null || next.getTime() > createdAt.getTime() + RETRY_WINDOW_MS)
        status = "failed";
      else nextAttemptAt = next;
    }
    try {
      await withOrg(db, claim.orgId, (tx) =>
        tx.insert(outboxDeliveries).values({
          orgId: claim.orgId,
          outboxEventId: claim.outboxEventId,
          endpointId: claim.endpointId,
          seq: claim.seq + 1,
          attempt: claim.attempt,
          status,
          statusCode: v.statusCode,
          error: v.error,
          deliveredAt: status === "delivered" ? now : null,
          nextAttemptAt,
          recordedAt: now,
        }),
      );
    } catch (e) {
      // The first commit wins: the lease ended and the claim function closed this row.
      if (isDuplicateClose(e)) return "already_closed";
      throw e;
    }
    return status;
  };

  let prepared:
    | {
        ev: typeof outboxEvents.$inferSelect;
        ep: typeof webhookEndpoints.$inferSelect;
        secret: string;
      }
    | undefined;
  try {
    prepared = await withOrg(db, claim.orgId, async (tx) => {
      const [ev] = await tx
        .select()
        .from(outboxEvents)
        .where(eq(outboxEvents.id, claim.outboxEventId));
      const [ep] = await tx
        .select()
        .from(webhookEndpoints)
        .where(eq(webhookEndpoints.id, claim.endpointId));
      if (ev === undefined || ep === undefined)
        throw new Error("claimed delivery lost its parents");
      return { ev, ep, secret: await readPii(tx, kek, claim.orgId, ep.secretPiiId) };
    });
  } catch {
    // Nothing was sent: a known failure, so the row closes `retry` (§2.5), never `lease_lost`.
    const [ev] = await withOrg(db, claim.orgId, (tx) =>
      tx.select().from(outboxEvents).where(eq(outboxEvents.id, claim.outboxEventId)),
    ).catch(() => []);
    return append(ev?.createdAt ?? null, {
      status: "retry",
      statusCode: null,
      error: null,
    });
  }
  const event = prepared.ev.event as OutboxEvent;
  if (!prepared.ep.active || event.erased !== undefined)
    return append(prepared.ev.createdAt, {
      status: "failed",
      statusCode: null,
      error: "endpoint_inactive",
    });
  let body: string;
  let headers: Record<string, string>;
  try {
    // With an `appOrigin` (the worker always passes one, `null` when it has none) the body is the
    // contract's: `receipt_url` added, the allowlist checked, and a delivery that cannot be built
    // right is never sent (AC-B2). Without it (tests of the signing and the verdicts) the stored
    // event goes out as it is.
    body = appOrigin === undefined ? JSON.stringify(event) : webhookBodyText(event, appOrigin);
    headers = signWebhook({
      id: event.id,
      timestamp: Math.floor(read().getTime() / 1000),
      payload: body,
      secrets: [prepared.secret],
    });
  } catch {
    // Nothing was built, so nothing left: a known failure, closed `retry` like a failed read.
    return append(prepared.ev.createdAt, { status: "retry", statusCode: null, error: null });
  }
  let verdict: DeliveryVerdict;
  try {
    const answer = await send({ url: prepared.ep.url, headers, body });
    verdict = classifyDelivery(answer, read());
  } catch {
    // Whether the request left is not known here (rule 5): `unknown`, never sent again by itself.
    // This includes a sender that refused to start (a bad header): a known no-send is still kept
    // as `unknown`, the conservative side.
    verdict = { status: "unknown", statusCode: null, error: null, retryAfterSeconds: null };
  }
  return append(prepared.ev.createdAt, verdict);
}

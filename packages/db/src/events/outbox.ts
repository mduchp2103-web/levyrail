import { randomBytes } from "node:crypto";
import { signWebhook, uuidv7 } from "@levyrail/contracts";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db.js";
import type { Kek } from "../pii/crypto.js";
import { readPii, storePii } from "../pii/vault.js";
import { type DeliveryError, outboxDeliveries, outboxEvents, webhookEndpoints } from "../schema.js";
import { withOrg } from "../tenancy.js";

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
 * Outbox: stores the event and one pending delivery per matching active endpoint. Call inside
 * the transaction that made the change, so the event exists if and only if the change does.
 * The same event id again is `duplicate`.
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
  const [row] = await db
    .insert(outboxEvents)
    .values({ orgId, event, createdAt: now })
    .onConflictDoNothing()
    .returning({ id: outboxEvents.id });
  if (row === undefined) return { status: "duplicate", deliveries: 0 };
  const targets = await db
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints)
    .where(
      and(
        eq(webhookEndpoints.orgId, orgId),
        eq(webhookEndpoints.active, true),
        sql`('*' = any(${webhookEndpoints.eventTypes}) or ${event.type} = any(${webhookEndpoints.eventTypes}))`,
      ),
    );
  if (targets.length > 0) {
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
  }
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
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}
export type SendWebhook = (req: WebhookRequest) => Promise<{ status: number }>;

/** Real sender: POST, no redirects, 10 s timeout. */
export const sendWebhook: SendWebhook = async (req) => {
  const res = await fetch(req.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...req.headers },
    body: req.body,
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status };
};

export type DeliveryOutcome = "delivered" | "retry" | "failed" | "unknown";

/**
 * Sends one claimed delivery, signed with Standard Webhooks (`webhook-id` = the event id, the
 * same on every retry, so the receiver can drop repeats), and appends the result row. Delivery
 * is at least once: a crash after the send but before the append means a resend after the lease.
 */
export async function deliver(
  db: Db,
  kek: Kek,
  claim: ClaimedDelivery,
  send: SendWebhook = sendWebhook,
  now: Date = new Date(),
): Promise<DeliveryOutcome> {
  const prepared = await withOrg(db, claim.orgId, async (tx) => {
    const [ev] = await tx
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.id, claim.outboxEventId));
    const [ep] = await tx
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.id, claim.endpointId));
    if (ev === undefined || ep === undefined) throw new Error("claimed delivery lost its parents");
    return { ev, ep, secret: await readPii(tx, kek, claim.orgId, ep.secretPiiId) };
  });
  const event = prepared.ev.event as OutboxEvent;
  const body = JSON.stringify(event);
  const headers = signWebhook({
    id: event.id,
    timestamp: Math.floor(now.getTime() / 1000),
    payload: body,
    secrets: [prepared.secret],
  });
  let statusCode: number | null = null;
  // A closed code only (ADR-028 §2.5; the CHECK of 0124), never the receiver's or the
  // transport's text. The classification of §2.5 comes with the bounded sender (step 4).
  let error: DeliveryError | null = null;
  let thrown = false;
  try {
    statusCode = (await send({ url: prepared.ep.url, headers, body })).status;
    if (statusCode < 200 || statusCode >= 300) error = "http";
  } catch {
    // Whether the request left is not known here (rule 5): `unknown`, never sent again by the
    // worker. The bounded sender of step 4 tells a known failure apart with its closed code.
    thrown = true;
  }
  let status: DeliveryOutcome = "delivered";
  let nextAttemptAt: Date | null = null;
  if (thrown) {
    status = "unknown";
  } else if (error !== null) {
    const next = new Date(now.getTime() + retryDelaySeconds(claim.attempt) * 1000);
    if (next.getTime() > prepared.ev.createdAt.getTime() + RETRY_WINDOW_MS) {
      status = "failed";
    } else {
      status = "retry";
      nextAttemptAt = next;
    }
  }
  await withOrg(db, claim.orgId, (tx) =>
    tx.insert(outboxDeliveries).values({
      orgId: claim.orgId,
      outboxEventId: claim.outboxEventId,
      endpointId: claim.endpointId,
      seq: claim.seq + 1,
      attempt: claim.attempt,
      status,
      statusCode,
      error,
      deliveredAt: status === "delivered" ? now : null,
      nextAttemptAt,
      recordedAt: now,
    }),
  );
  return status;
}

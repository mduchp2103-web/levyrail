// The webhook endpoints on PostgreSQL (ADR-028 §2.1, §2.5, §2.6; docs/api-spec-v1.md §4.19). Every call
// runs under `withOrg` of the session's org (hard rule 2): the table's row-level security and the
// functions read the org from the transaction setting, never from a value this store trusts. Creating
// goes through `registerWebhookEndpoint` (the secret in the vault, then `create_webhook_endpoint()`
// with its `created` event and the per-org caps) and switching through `set_webhook_endpoint_active()`;
// the two person buttons go through `send_webhook_ping()` and `resend_webhook_delivery()`; this store
// adds no other writer. A refusal of the caps is `LRO01`; any other database error is left
// as an error (500), since the route has checked the same rules first.
import {
  type Db,
  type Kek,
  registerWebhookEndpoint,
  resendWebhookDelivery,
  sendWebhookPing,
  setWebhookEndpointActive,
  webhookDeliveryStates,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import {
  type StoredWebhookDelivery,
  type StoredWebhookEndpoint,
  TooManyWebhookEndpoints,
  WebhookEndpointInactive,
  WebhookRoleRefused,
  type WebhookDeliveryCursor,
  type WebhookDeliveryStore,
  type WebhookStore,
} from "./routes/webhook-store.js";

/** The SQLSTATE of a database error, through driver wrappers; never its message. */
function sqlState(e: unknown): string | undefined {
  let x: unknown = e;
  for (let depth = 0; depth < 8 && typeof x === "object" && x !== null; depth++) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    x = (x as { cause?: unknown }).cause;
  }
  return undefined;
}

/** True when an error, or one of its causes, carries this text (the database's own, fixed message). */
function hasMessage(e: unknown, text: string): boolean {
  let x: unknown = e;
  for (let depth = 0; depth < 8 && typeof x === "object" && x !== null; depth++) {
    const m = (x as { message?: unknown }).message;
    if (typeof m === "string" && m.includes(text)) return true;
    x = (x as { cause?: unknown }).cause;
  }
  return false;
}

/** The most pages `pairState` reads: 100 rows each, so one pair is searched among 5 000 events. */
const PAIR_PAGES = 50;

/**
 * The current row of one pair. The list is newest first by the event's time, so the search starts
 * just after that time (read from the org's own events) and pages on until the pair is found: many
 * events can share one timestamp (one transaction writes them), so the pair may be on a later page.
 */
async function pairState(
  tx: Db,
  eventId: string,
  endpointId: string,
): Promise<StoredWebhookDelivery | null> {
  // One microsecond past the event's time, as the cursor's text: the list is `<` the cursor.
  const found: unknown = await tx.execute(sql`
    SELECT to_char((created_at + interval '1 microsecond') AT TIME ZONE 'UTC',
                   'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS own
      FROM outbox_events
     WHERE org_id = nullif(current_setting('app.org_id', true), '')::uuid
       AND event ->> 'id' = ${eventId} LIMIT 1`);
  const first = rowsOf<{ at: string; own: string }>(found)[0];
  if (first === undefined) return null;
  let after: WebhookDeliveryCursor = {
    at: first.at,
    eventId: "~",
    endpointId: "ffffffff-ffff-ffff-ffff-ffffffffffff",
  };
  for (let page = 0; page < PAIR_PAGES; page++) {
    const rows = await webhookDeliveryStates(tx, { endpointId, limit: 100, after });
    const hit = rows.find((r) => r.eventId === eventId);
    if (hit !== undefined) return hit;
    const last = rows[rows.length - 1];
    // A short page is the end of the list; a row older than the event means the pair is not here
    // (the texts are fixed-width UTC, so they compare as times).
    if (rows.length < 100 || last === undefined || last.cursor.at < first.own) return null;
    after = last.cursor;
  }
  return null;
}

interface Row {
  id: string;
  url: string;
  event_types: string[];
  active: boolean;
  created_at: Date | string;
  last_kind: string | null;
}

const rowsOf = <T = Row>(result: unknown): T[] =>
  Array.isArray(result) ? (result as T[]) : (result as { rows: T[] }).rows;

/**
 * The endpoint rows of the session's org with the kind of the latest endpoint event of each: the
 * reason an endpoint is off (`deactivated` is a person, `auto_deactivated` the worker). `id` limits it
 * to one row.
 */
async function read(tx: Db, id: string | null): Promise<StoredWebhookEndpoint[]> {
  const result: unknown = await tx.execute(sql`
    SELECT w.id, w.url, w.event_types, w.active, w.created_at,
           (SELECT e.kind FROM webhook_endpoint_events e
             WHERE e.endpoint_id = w.id
             ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1) AS last_kind
      FROM webhook_endpoints w
     WHERE w.org_id = nullif(current_setting('app.org_id', true), '')::uuid
       AND (${id}::uuid IS NULL OR w.id = ${id}::uuid)
     ORDER BY w.created_at DESC, w.id DESC`);
  return rowsOf(result).map((r) => ({
    id: r.id,
    url: r.url,
    eventTypes: r.event_types,
    active: r.active,
    disabledReason: r.active
      ? null
      : r.last_kind === "deactivated"
        ? "person"
        : r.last_kind === "auto_deactivated"
          ? "failing"
          : null,
    createdAt: new Date(r.created_at),
  }));
}

export function dbWebhookStore(db: Db, kek: Kek): WebhookStore & WebhookDeliveryStore {
  return {
    list: (orgId) => withOrg(db, orgId, (tx) => read(tx, null)),
    create: async (orgId, userId, url, eventTypes) => {
      try {
        return await withOrg(db, orgId, async (tx) => {
          const made = await registerWebhookEndpoint(tx, kek, orgId, url, eventTypes, userId);
          const [endpoint] = await read(tx, made.id);
          if (endpoint === undefined) throw new Error("the new webhook endpoint cannot be read");
          return { endpoint, secret: made.secret };
        });
      } catch (e) {
        const state = sqlState(e);
        if (state === "LRO01") throw new TooManyWebhookEndpoints();
        if (state === "42501") throw new WebhookRoleRefused();
        throw e;
      }
    },
    setActive: async (orgId, userId, id, active) => {
      try {
        return await withOrg(db, orgId, async (tx) => {
          await setWebhookEndpointActive(tx, id, userId, active);
          const [endpoint] = await read(tx, id);
          return endpoint ?? null;
        });
      } catch (e) {
        const state = sqlState(e);
        if (state === "LRO01") throw new TooManyWebhookEndpoints();
        if (state === "42501") throw new WebhookRoleRefused();
        // `no_data_found`: not this org's endpoint, or an unknown id: the same answer.
        if (state === "P0002") return null;
        throw e;
      }
    },
    deliveries: (orgId, q) =>
      withOrg(db, orgId, (tx) =>
        webhookDeliveryStates(tx, {
          endpointId: q.endpointId,
          state: q.state,
          limit: q.limit,
          after: q.after,
        }),
      ),
    ping: async (orgId, userId, endpointId) => {
      try {
        return await withOrg(db, orgId, async (tx) => {
          const eventId = await sendWebhookPing(tx, endpointId, userId);
          const queued = await pairState(tx, eventId, endpointId);
          if (queued === null) throw new Error("the queued webhook ping cannot be read");
          return queued;
        });
      } catch (e) {
        const state = sqlState(e);
        if (state === "42501") throw new WebhookRoleRefused();
        // `no_data_found` (not this org's endpoint) and a user of another org: the same 404.
        if (state === "P0002" || state === "23503") return null;
        if (state === "P0001" && hasMessage(e, "endpoint_inactive")) {
          throw new WebhookEndpointInactive();
        }
        throw e;
      }
    },
    resend: async (orgId, userId, eventId, endpointId) => {
      try {
        return await withOrg(db, orgId, async (tx) => {
          const result = await resendWebhookDelivery(tx, eventId, endpointId, userId);
          if (result === "not_resendable") return result;
          const queued = await pairState(tx, eventId, endpointId);
          if (queued === null) throw new Error("the resent webhook delivery cannot be read");
          return queued;
        });
      } catch (e) {
        const state = sqlState(e);
        if (state === "42501") throw new WebhookRoleRefused();
        if (state === "P0002" || state === "23503") return null;
        throw e;
      }
    },
  };
}

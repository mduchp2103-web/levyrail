// The webhook endpoints on PostgreSQL (ADR-028 §2.1, §2.5, §2.6; docs/api-spec-v1.md §4.19). Every call
// runs under `withOrg` of the session's org (hard rule 2): the table's row-level security and the
// functions read the org from the transaction setting, never from a value this store trusts. Creating
// goes through `registerWebhookEndpoint` (the secret in the vault, then `create_webhook_endpoint()`
// with its `created` event and the per-org caps) and switching through `set_webhook_endpoint_active()`;
// this store adds no other writer. A refusal of the caps is `LRO01`; any other database error is left
// as an error (500), since the route has checked the same rules first.
import {
  type Db,
  type Kek,
  registerWebhookEndpoint,
  setWebhookEndpointActive,
  withOrg,
} from "@levyrail/db";
import { sql } from "drizzle-orm";
import {
  type StoredWebhookEndpoint,
  TooManyWebhookEndpoints,
  WebhookRoleRefused,
  type WebhookStore,
} from "./routes/webhooks.js";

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

interface Row {
  id: string;
  url: string;
  event_types: string[];
  active: boolean;
  created_at: Date | string;
  last_kind: string | null;
}

const rowsOf = (result: unknown): Row[] =>
  Array.isArray(result) ? (result as Row[]) : (result as { rows: Row[] }).rows;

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

export function dbWebhookStore(db: Db, kek: Kek): WebhookStore {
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
  };
}

// The deliveries of the webhook endpoints of an org (docs/api-spec-v1.md §4.19; docs/adr/ADR-028
// §2.5, §2.6): the list, "send a test" and "resend", the second PR of ADR-028 step 6. Session only;
// the org and the user come from the session (hard rule 2). The list is open to any person of the org
// and needs no CSRF header; a test and a resend need the role `admin` or above, the CSRF header, and
// share a limit of 10 a minute per org. A resend queues the pair again with the same `webhook-id`
// and records who pressed; Levyrail never sends an `unknown` delivery again on its own (hard rule 5).
import {
  ListWebhookDeliveriesQuery,
  ResendWebhookDeliveryRequest,
  WEBHOOK_DELIVERY_ERRORS,
  WebhookDelivery,
  WebhookDeliveryList,
  WebhookEventId,
} from "@levyrail/contracts/api";
import { rateLimitHit } from "@levyrail/db";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Env } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import { tooMany } from "../auth/rate-limit.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { parseBody } from "./actions.js";
import { signedInPerson } from "./person-session.js";
import { signedInGate } from "./signed-in.js";
import {
  type StoredWebhookDelivery,
  type WebhookDeliveryCursor,
  type WebhookDeliveryStore,
  WebhookEndpointInactive,
  WebhookRoleRefused,
  type WebhookStore,
} from "./webhook-store.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MINUTE = 60;
const SENDS_PER_ORG_PER_MINUTE = 10;
const DEFAULT_LIMIT = 25;

const KNOWN_ERRORS: ReadonlySet<string> = new Set(WEBHOOK_DELIVERY_ERRORS);

function shown(d: StoredWebhookDelivery): WebhookDelivery {
  const waiting = d.state === "pending" || d.state === "retry";
  const out = WebhookDelivery.safeParse({
    event_id: d.eventId,
    type: d.eventType,
    endpoint_id: d.endpointId,
    state: d.state,
    attempt: d.attempt,
    last_status: d.lastStatus,
    // A text recorded before the closed list is never shown.
    error: d.error === null ? null : KNOWN_ERRORS.has(d.error) ? d.error : "other",
    occurred_at: d.occurredAt.toISOString(),
    // A `claimed` delivery's lease time is not shown.
    next_attempt_at: waiting && d.nextAttemptAt !== null ? d.nextAttemptAt.toISOString() : null,
  });
  // The answer must match its contract: a mismatch is an error, never a wrong body.
  if (!out.success) throw new Error("a webhook delivery does not match its contract");
  return out.data;
}

const CursorBody = z.tuple([z.iso.datetime(), WebhookEventId, z.uuid()]);

const encodeCursor = (c: WebhookDeliveryCursor): string =>
  Buffer.from(JSON.stringify([c.occurredAt.toISOString(), c.eventId, c.endpointId])).toString(
    "base64url",
  );

function decodeCursor(raw: string): WebhookDeliveryCursor | null {
  try {
    const parsed = CursorBody.safeParse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
    if (!parsed.success) return null;
    const [at, eventId, endpointId] = parsed.data;
    return { occurredAt: new Date(at), eventId, endpointId: endpointId.toLowerCase() };
  } catch {
    return null;
  }
}

export function registerWebhookDeliveryRoutes(
  app: Hono<Env>,
  deps: ApiDeps,
  endpoints: WebhookStore,
  store: WebhookDeliveryStore,
): void {
  const signedIn = signedInGate(deps);
  const now = () => (deps.now ?? (() => new Date()))();

  app.get("/v1/webhooks/deliveries", async (c) => {
    const state = await signedInPerson(c, deps, { csrf: false });
    if (state instanceof Response) return state;
    const queries = c.req.queries();
    if (Object.values(queries).some((v) => v.length !== 1))
      return problemResponse(c, "validation_failed", { detail: "a query parameter is repeated" });
    const q = ListWebhookDeliveriesQuery.safeParse(c.req.query());
    if (!q.success)
      return problemResponse(c, "validation_failed", {
        errors: q.error.issues.map((i) => ({
          path: `$.${i.path.map(String).join(".") || "query"}`,
          message: i.message,
        })),
      });
    const { orgId } = state.session;
    const endpointId = q.data.endpoint_id?.toLowerCase() ?? null;
    // An endpoint of another org (or none) is the generic 404, as on every webhook route.
    if (endpointId !== null) {
      const own = await endpoints.list(orgId);
      if (!own.some((e) => e.id === endpointId)) return problemResponse(c, "not_found");
    }
    let after: WebhookDeliveryCursor | null = null;
    if (q.data.cursor !== undefined) {
      after = decodeCursor(q.data.cursor);
      if (after === null)
        return problemResponse(c, "validation_failed", { detail: "invalid cursor" });
    }
    const limit = q.data.limit === undefined ? DEFAULT_LIMIT : Number(q.data.limit);
    const filter = { endpointId, state: q.data.state ?? null };
    // One row more than asked tells whether another page exists; the database gives at most 100
    // rows, so a page of 100 asks for the next row on its own.
    const rows = await store.deliveries(orgId, {
      ...filter,
      limit: Math.min(limit + 1, 100),
      after,
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    let more = rows.length > limit;
    if (limit === 100 && rows.length === 100 && last !== undefined) {
      const probe = await store.deliveries(orgId, {
        ...filter,
        limit: 1,
        after: { occurredAt: last.occurredAt, eventId: last.eventId, endpointId: last.endpointId },
      });
      more = probe.length > 0;
    }
    const out = WebhookDeliveryList.safeParse({
      data: page.map(shown),
      next_cursor:
        more && last !== undefined
          ? encodeCursor({
              occurredAt: last.occurredAt,
              eventId: last.eventId,
              endpointId: last.endpointId,
            })
          : null,
    });
    if (!out.success) throw new Error("the webhook deliveries do not match their contract");
    return c.json(out.data, 200);
  });

  /** The role and the shared limit, in that order, so a refused role is not counted. */
  const sendGate = async (
    c: Context<Env>,
    orgId: string,
    role: string,
  ): Promise<Response | null> => {
    const refused = requireRole(c, role, "admin");
    if (refused !== null) return refused;
    let hit;
    try {
      hit = await rateLimitHit(deps.db, `webhook_send:${orgId}`, MINUTE, SENDS_PER_ORG_PER_MINUTE);
    } catch {
      // The limiter's store cannot be read: nothing is written (spec §4.19).
      return problemResponse(c, "service_unavailable");
    }
    return hit.allowed ? null : tooMany(hit, now(), MINUTE);
  };

  const roleRefused = (c: Context<Env>) =>
    problemResponse(c, "insufficient_role", { required_role: "admin" });

  app.post("/v1/webhooks/endpoints/:id/test", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    const { orgId, userId, role } = state.session;
    const blocked = await sendGate(c, orgId, role);
    if (blocked !== null) return blocked;
    const id = c.req.param("id");
    if (!UUID.test(id)) return problemResponse(c, "not_found");
    try {
      const sent = await store.ping(orgId, userId, id.toLowerCase());
      if (sent === null) return problemResponse(c, "not_found");
      return c.json(shown(sent), 202);
    } catch (e) {
      if (e instanceof WebhookEndpointInactive) return problemResponse(c, "endpoint_inactive");
      if (e instanceof WebhookRoleRefused) return roleRefused(c);
      throw e;
    }
  });

  app.post("/v1/webhooks/deliveries/:event_id/resend", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    const { orgId, userId, role } = state.session;
    const blocked = await sendGate(c, orgId, role);
    if (blocked !== null) return blocked;
    const body = await parseBody(c, ResendWebhookDeliveryRequest);
    if (body instanceof Response) return body;
    const eventId = WebhookEventId.safeParse(c.req.param("event_id"));
    if (!eventId.success) return problemResponse(c, "not_found");
    try {
      const sent = await store.resend(orgId, userId, eventId.data, body.endpoint_id.toLowerCase());
      if (sent === null) return problemResponse(c, "not_found");
      if (sent === "not_resendable") return problemResponse(c, "delivery_not_resendable");
      return c.json(shown(sent), 202);
    } catch (e) {
      if (e instanceof WebhookRoleRefused) return roleRefused(c);
      throw e;
    }
  });
}

// The webhook endpoints of an org (docs/api-spec-v1.md §4.19; docs/adr/ADR-028 §2.1, §2.6): three
// session routes of a person of the org, the first PR of ADR-028 step 6. The org and the user come
// from the session, never from a request (hard rule 2); an agent key is `403 wrong_principal_kind`
// and a person's key `403 session_required`. Every method needs the CSRF header, a read too, since
// the list can return a URL that is a secret. Creating and switching need the role `admin` or above
// (`403 insufficient_role`); any person of the org reads the list, and a `viewer` or an `approver`
// sees the scheme and host of each URL only. An endpoint never changes except `active`: there is no
// route that edits or deletes one. The secret is in the `201` answer once and in no log, error or
// later read. The test, resend and deliveries routes are the next PR.
import {
  CreateWebhookEndpointRequest,
  CreatedWebhookEndpoint,
  SetWebhookEndpointStateRequest,
  WebhookEndpoint,
  WebhookEndpointList,
} from "@levyrail/contracts/api";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { requireRole, roleAtLeast } from "../auth/member-role.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkWebhookUrl, webhookUrlOrigin } from "../webhook-url.js";
import { parseBody } from "./actions.js";
import { registerWebhookDeliveryRoutes } from "./webhook-deliveries.js";
import {
  type StoredWebhookEndpoint,
  TooManyWebhookEndpoints,
  WebhookRoleRefused,
  type WebhookStore,
} from "./webhook-store.js";

export * from "./webhook-store.js";
import { signedInGate } from "./signed-in.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function shown(e: StoredWebhookEndpoint, full: boolean): WebhookEndpoint {
  const out = WebhookEndpoint.safeParse({
    id: e.id,
    url: full ? e.url : webhookUrlOrigin(e.url),
    event_types: e.eventTypes,
    active: e.active,
    disabled_reason: e.active ? null : e.disabledReason,
    created_at: e.createdAt.toISOString(),
  });
  // The answer must match its contract: a mismatch is an error, never a wrong body.
  if (!out.success) throw new Error("a webhook endpoint does not match its contract");
  return out.data;
}

export function registerWebhookRoutes(app: Hono<Env>, deps: ApiDeps, store: WebhookStore): void {
  const signedIn = signedInGate(deps);
  registerWebhookDeliveryRoutes(app, deps, store);

  app.get("/v1/webhooks/endpoints", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    if (Object.keys(c.req.queries()).length > 0)
      return problemResponse(c, "validation_failed", { detail: "unknown query parameter" });
    const full = roleAtLeast(state.session.role, "admin");
    const rows = await store.list(state.session.orgId);
    const out = WebhookEndpointList.safeParse({ endpoints: rows.map((r) => shown(r, full)) });
    if (!out.success) throw new Error("the webhook endpoint list does not match its contract");
    return c.json(out.data, 200);
  });

  app.post("/v1/webhooks/endpoints", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    const { orgId, userId, role } = state.session;
    const refused = requireRole(c, role, "admin");
    if (refused !== null) return refused;

    const input = await parseBody(c, CreateWebhookEndpointRequest);
    if (input instanceof Response) return input;
    const url = checkWebhookUrl(input.url);
    if (!url.ok)
      return problemResponse(c, "validation_failed", {
        errors: [{ path: "$.url", message: "not an allowed webhook address" }],
      });
    try {
      const made = await store.create(orgId, userId, url.href, input.event_types);
      const out = CreatedWebhookEndpoint.safeParse({
        endpoint: shown(made.endpoint, true),
        secret: made.secret,
      });
      if (!out.success) throw new Error("the created webhook endpoint does not match its contract");
      return c.json(out.data, 201, { "Cache-Control": "no-store" });
    } catch (e) {
      if (e instanceof TooManyWebhookEndpoints) return problemResponse(c, "too_many_endpoints");
      if (e instanceof WebhookRoleRefused)
        return problemResponse(c, "insufficient_role", { required_role: "admin" });
      throw e;
    }
  });

  app.post("/v1/webhooks/endpoints/:id/state", async (c) => {
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    const { orgId, userId, role } = state.session;
    const refused = requireRole(c, role, "admin");
    if (refused !== null) return refused;

    const input = await parseBody(c, SetWebhookEndpointStateRequest);
    if (input instanceof Response) return input;
    const id = c.req.param("id");
    if (!UUID.test(id)) return problemResponse(c, "not_found");
    try {
      const changed = await store.setActive(orgId, userId, id.toLowerCase(), input.active);
      if (changed === null) return problemResponse(c, "not_found");
      return c.json(shown(changed, true), 200);
    } catch (e) {
      if (e instanceof TooManyWebhookEndpoints) return problemResponse(c, "too_many_endpoints");
      if (e instanceof WebhookRoleRefused)
        return problemResponse(c, "insufficient_role", { required_role: "admin" });
      throw e;
    }
  });
}

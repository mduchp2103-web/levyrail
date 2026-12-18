// The three WooCommerce connect routes (docs/connectors/woocommerce.md §5; ADR-011c §2):
// `POST /v1/connectors/woocommerce/start`, `POST …/callback` and `GET …/return`. Glue over `flow.ts`:
// the session gate and the body limits live here, the rules live there. The org and user of `start`
// are the session's; the callback has no session and answers one `400` for every refusal; the
// return answers a `303` to the configured origin's connectors page and clears the binding cookie.
import type { Context, Hono, MiddlewareHandler } from "hono";
import { z } from "zod";
import type { Env } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import { OAUTH_COOKIE, OAUTH_COOKIE_CLEAR, oauthCookie } from "../auth/oauth-login.js";
import { problemResponse } from "../problems.js";
import { checkBody, readBounded } from "../routes/actions.js";
import { type ActiveSession, signedInGate } from "../routes/signed-in.js";
import type { ApiDeps } from "../deps.js";
import {
  WOOCOMMERCE_FLOW_TTL_SECONDS,
  type WoocommerceConnectDeps,
  acceptCallback,
  finishReturn,
  startConnect,
} from "./flow.js";

/** `POST …/start`: the store as the person typed it. Strict. */
export const WoocommerceStartRequest = z.strictObject({ store: z.string().min(1).max(2048) });

/** The callback's body is closed at 4 KiB (spec §5 step 2). */
const CALLBACK_MAX_BODY = 4 * 1024;
const START_MAX_BODY = 4 * 1024;

export interface WoocommerceRoutesDeps extends WoocommerceConnectDeps {
  /**
   * The session gate of `start`: session cookie and CSRF header. The app passes `{ deps }` and the
   * route calls `signedInGate(deps)` inline, where the CSRF drift scan sees it; tests pass a gate.
   */
  readonly signedIn:
    ((c: Context<Env>) => Promise<ActiveSession | Response>) | { readonly deps: ApiDeps };
  /**
   * The limits of spec §5, both required so that a wiring that leaves one out does not compile:
   * `start` runs after the gate and the role check, on the person (a per-user limit), and answers a
   * `Response` to refuse; `callback` runs first, on the address (a per-IP limit).
   */
  readonly limits: {
    readonly start: (
      c: Context<Env>,
      who: { readonly orgId: string; readonly userId: string },
    ) => Promise<Response | null>;
    readonly callback: MiddlewareHandler;
  };
}

export function registerWoocommerceConnectRoutes(app: Hono<Env>, d: WoocommerceRoutesDeps): void {
  const { appOrigin } = d;

  app.post("/v1/connectors/woocommerce/start", async (c) => {
    const gate = d.signedIn;
    const state = typeof gate === "function" ? await gate(c) : await signedInGate(gate.deps)(c);
    if (state instanceof Response) return state;
    // The tenant is the session's only (hard rule 2).
    const { orgId, userId, role } = state.session;
    // An owner or admin only (spec §5 step 1), before anything is sent to a store.
    const refusedRole = requireRole(c, role, "admin");
    if (refusedRole !== null) return refusedRole;
    const limited = await d.limits.start(c, { orgId, userId });
    if (limited !== null) return limited;

    const text = await readBounded(c.req.raw, START_MAX_BODY);
    if (text === null) return problemResponse(c, "validation_failed", { detail: "body too large" });
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    const input = checkBody(WoocommerceStartRequest, json);
    if (input instanceof Response) return input;
    if (d.key === null)
      return problemResponse(c, "service_unavailable", {
        detail: "connecting an account is not configured",
      });

    const r = await startConnect(d, { orgId, userId, sessionId: state.sessionId }, input.store);
    switch (r.kind) {
      case "refused":
        return r.code === "invalid_store"
          ? problemResponse(c, "validation_failed", { detail: "store" })
          : problemResponse(c, "provider_unavailable", {
              detail:
                "the store does not offer the WooCommerce REST API (turn on pretty permalinks and check that WooCommerce is active)",
            });
      case "connector_exists":
        return problemResponse(c, "connector_exists");
      // The session ended or the org was locked after the gate: the gate's own answer for a locked
      // org is the closest (as the OAuth start).
      case "not_allowed":
        return problemResponse(c, "account_locked");
      case "unavailable":
        return problemResponse(c, "service_unavailable", {
          detail: "connecting an account is not configured",
        });
      case "started":
        return c.json({ authorize_url: r.authorizeUrl }, 200, {
          "Cache-Control": "no-store",
          // Lax: the store's redirect back is a top-level GET from another site (ADR-011 §2.1).
          "Set-Cookie": `${OAUTH_COOKIE}=${r.state}; Path=/; Max-Age=${String(WOOCOMMERCE_FLOW_TTL_SECONDS)}; HttpOnly; Secure; SameSite=Lax`,
        });
    }
  });

  app.post("/v1/connectors/woocommerce/callback", d.limits.callback, async (c) => {
    // One answer for every refusal: the store learns nothing from which rule it was.
    const refused = () =>
      problemResponse(c, "validation_failed", {}, { "Cache-Control": "no-store" });
    const text = await readBounded(c.req.raw, CALLBACK_MAX_BODY);
    if (text === null || !(await acceptCallback(d, text))) return refused();
    return c.json({}, 200, { "Cache-Control": "no-store" });
  });

  // Every answer goes back to the configured origin's connectors page, never to a request value.
  const to = (query: string) =>
    new Response(null, {
      status: 303,
      headers: {
        Location: `${appOrigin}/connectors?${query}`,
        "Cache-Control": "no-store",
        "Set-Cookie": OAUTH_COOKIE_CLEAR,
      },
    });

  app.get("/v1/connectors/woocommerce/return", async (c) => {
    const result = await finishReturn(d, {
      cookie: oauthCookie(c.req.header("Cookie")),
      state: c.req.query("user_id"),
      success: c.req.query("success"),
    });
    return result.kind === "connected" ? to("connected=woocommerce") : to(`error=${result.error}`);
  });
}

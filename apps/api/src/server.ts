import { serve } from "@hono/node-server";

/**
 * Entry point for a real process. Wiring a database, the rule packs and the signing key
 * (LEVYRAIL_QUOTE_SIGNING_JWK) is a deployment decision (where the API runs is a founder
 * question), so this refuses to start until it is wired.
 */
export function listen(app: { fetch: (r: Request) => Response | Promise<Response> }, port = 8787) {
  return serve({ fetch: app.fetch, port });
}

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  throw new Error("apps/api: no deployment wiring yet; import createApp and call listen()");
}

import { serve } from "@hono/node-server";
import type { RuntimeSettings } from "@levyrail/contracts";
import { checkApiStartup } from "./startup.js";

/**
 * Entry point for a real process. Wiring a database, the rule packs and the signing key
 * (LEVYRAIL_QUOTE_SIGNING_JWK) is a deployment decision (where the API runs is a founder
 * question), so this refuses to start until it is wired.
 */
export function listen(
  app: { fetch: (r: Request) => Response | Promise<Response> },
  port = 8787,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  apiRuntime(env);
  return serve({ fetch: app.fetch, port });
}

/**
 * The API's startup check (ADR-001b, ADR-001c §4; spec LEV-005 §1.4): LEVYRAIL_ENV unset →
 * production, an unknown value → refuse; any development variable outside development, even
 * empty → refuse (`checkApiStartup`).
 */
export function apiRuntime(env: Readonly<Record<string, string | undefined>>): RuntimeSettings {
  return checkApiStartup(env);
}

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  throw new Error("apps/api: no deployment wiring yet; import createApp and call listen()");
}

import { serve } from "@hono/node-server";
import type { RuntimeSettings } from "@levyrail/contracts";
import { checkApiStartup } from "./startup.js";

/**
 * Serves an app after the start-up check. The real process entry is `main.ts`; this stays for
 * callers that bring their own app (tests).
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
 * production, an unknown value → refuse; any of the four development variables present outside
 * development, even empty → refuse.
 */
export function apiRuntime(env: Readonly<Record<string, string | undefined>>): RuntimeSettings {
  return checkApiStartup(env);
}

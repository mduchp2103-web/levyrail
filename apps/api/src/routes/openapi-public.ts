// `GET /openapi.json` (docs/api-spec-v1.md §6.6h, docs/integrations/agent-discovery.md §4.2): the
// public projection of this API's OpenAPI document, for an agent or a model that wants to know what
// it can call. No credential: no header or cookie is read, and the route reads no table. The app's
// per-IP limiter does use the database, behind the role gate, as for the anchor addresses (app.ts).
// The document is built from the code of the deployed commit, once, when the route is registered;
// "live" means implemented in that document. The answer is cacheable for five minutes.
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { buildOpenApi } from "../openapi.js";
import { publicOpenApi } from "../openapi-public.js";

const PUBLIC_CACHE = { "Cache-Control": "public, max-age=300" } as const;

export const PUBLIC_OPENAPI_PATH = "/openapi.json";

export function registerPublicOpenApiRoute(app: Hono<Env>): void {
  // Serialised once: the document is the same for every caller, so it is not rebuilt per request.
  const body = JSON.stringify(publicOpenApi(buildOpenApi()));
  app.get(PUBLIC_OPENAPI_PATH, (c) =>
    c.body(body, 200, { ...PUBLIC_CACHE, "Content-Type": "application/json" }),
  );
}

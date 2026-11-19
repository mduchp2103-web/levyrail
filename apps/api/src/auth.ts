import { type ApiKeyScope, ApiKeyError, type VerifiedApiKey, verifyApiKey } from "@levyrail/db";
import type { MiddlewareHandler } from "hono";
import type { ApiDeps } from "./deps.js";
import { problemResponse } from "./problems.js";

export type Env = { Variables: { auth: VerifiedApiKey } };

/** `Authorization: Bearer <key>` with the given scope; every failure to authenticate is 401. */
export function requireScope(deps: ApiDeps, scope: ApiKeyScope): MiddlewareHandler<Env> {
  return async (c, next) => {
    const m = /^Bearer (\S+)$/.exec(c.req.header("Authorization") ?? "");
    if (m?.[1] === undefined)
      return problemResponse(c, "unauthorized", {}, { "WWW-Authenticate": "Bearer" });
    let key: VerifiedApiKey;
    try {
      key = await verifyApiKey(deps.db, m[1], deps.apiKey);
    } catch (e) {
      if (e instanceof ApiKeyError)
        return problemResponse(c, "unauthorized", {}, { "WWW-Authenticate": "Bearer" });
      throw e;
    }
    if (!key.scopes.includes(scope))
      return problemResponse(c, "forbidden_scope", { detail: `requires scope ${scope}` });
    c.set("auth", key);
    await next();
    return undefined;
  };
}

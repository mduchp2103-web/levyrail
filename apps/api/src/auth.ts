import {
  type ApiKeyScope,
  ApiKeyError,
  type RateLimitHit,
  type VerifiedApiKey,
  verifyApiKey,
} from "@levyrail/db";
import type { Context, MiddlewareHandler } from "hono";
import {
  type Counted,
  createCounter,
  positiveInt,
  rateLimitHeaders,
  refusal,
  tooMany,
} from "./auth/rate-limit.js";
import {
  ambiguousCredentials,
  accountLocked,
  csrfFailed,
  csrfOk,
  expectedSessionMismatch,
  readSession,
  sessionCookiePresent,
  unauthorized as sessionUnauthorized,
} from "./auth/session.js";
import type { ApiDeps } from "./deps.js";
import { problemResponse } from "./problems.js";

export type Env = { Variables: { auth: VerifiedApiKey } };

/**
 * What a dashboard session may do (ADR-005 §2.3): the same as a human key of its user.
 * `policies:write` and `kill_switch:write` are a person's scopes (0036): a session has them as a
 * human key of its user does (`HUMAN_KEY_SCOPES`, same set; `test/auth/api-keys.test.ts` keeps them equal, #465).
 */
export const SESSION_SCOPES: readonly ApiKeyScope[] = [
  "actions:read",
  "receipts:read",
  "approvals:decide",
  "policies:write",
  "kill_switch:write",
];

/** `Authorization: Bearer <key>` or a session, with the given scope; no credential is 401. */
export function requireScope(deps: ApiDeps, scope: ApiKeyScope): MiddlewareHandler<Env> {
  return requireScopeFor(deps, () => scope);
}

const bearerUnauthorized = (c: Context) =>
  problemResponse(c, "unauthorized", {}, { "WWW-Authenticate": "Bearer" });

/** One per-credential counter per app: its memory of refusals is shared by all routes. */
const counters = new WeakMap<ApiDeps, (bucket: string) => Promise<Counted>>();
function credentialCounter(deps: ApiDeps): ((bucket: string) => Promise<Counted>) | null {
  if (deps.rateLimit === undefined) return null;
  let counter = counters.get(deps);
  if (counter === undefined) {
    counter = createCounter(deps.db, {
      windowSeconds: 60,
      max: positiveInt("keyPerMinute", deps.rateLimit.keyPerMinute ?? 60),
      budgetMs: positiveInt("hitTimeoutMs", deps.rateLimit.hitTimeoutMs ?? 2_000),
      clock: deps.rateLimit.clock ?? (() => new Date()),
    });
    counters.set(deps, counter);
  }
  return counter;
}

/**
 * The per-credential limit (`session:<id>`) for a session-only route that reads its credential
 * itself: the same counter and answers as `requireScopeFor`. The shared session gates (`signedInGate`, `signedInPerson`) call it once, after CSRF; a route behind them must not. Null: counted and
 * allowed, or no limit is wired. Otherwise `429`, or `503` when the counter cannot be written
 * (fail closed).
 */
export async function credentialLimit(deps: ApiDeps, bucket: string): Promise<Response | null> {
  const count = credentialCounter(deps);
  if (count === null) return null;
  const counted = await count(bucket);
  if (counted === "error" || counted === "late") {
    deps.logger?.error(`rate limit: credential counter ${counted}`);
    return refusal("service_unavailable", { "Retry-After": "5" });
  }
  return counted.allowed ? null : tooMany(counted, (deps.rateLimit?.clock ?? (() => new Date()))());
}

/**
 * Authenticates a request and checks its scope (ADR-005 §2.3, §2.5, §2.12). `scopeOf` lets the
 * scope depend on the principal (cancel: `actions:write` for an agent key, `approvals:decide`
 * for a person); `null` → 403 for this principal.
 *
 * One credential per request:
 * - a session cookie **and** an `Authorization` header → `400 ambiguous_credentials`;
 * - a session cookie: it must be a live session (else `401`, cookies cleared; never a fall
 *   through to "no credential"), and every method except GET and HEAD needs this session's CSRF
 *   token (`403 csrf_failed`), after `Levyrail-Expected-Session`, when sent, names this session
 *   (`409 session_changed`, ADR-005 §9). The principal is the session's user in the session's org;
 * - otherwise a Bearer key, as before.
 * Then the per-credential rate limit (`key:<id>` or `session:<id>`), then the scope.
 * Tenant scope always comes from the credential (hard rule 2).
 */
export function requireScopeFor(
  deps: ApiDeps,
  scopeOf: (key: VerifiedApiKey) => ApiKeyScope | null,
): MiddlewareHandler<Env> {
  return async (c, next) => {
    const sessions =
      deps.session === undefined
        ? null
        : { db: deps.db, sessionSecret: deps.session.sessionSecret };
    const hasCookie = sessions !== null && sessionCookiePresent(c);
    const authorization = c.req.header("Authorization");
    if (hasCookie && authorization !== undefined) return ambiguousCredentials();

    let principal: VerifiedApiKey;
    let bucket: string;
    if (hasCookie) {
      const state = await readSession(sessions, c);
      if (state.kind !== "active") return sessionUnauthorized(state);
      // The tab's session is not the cookie's: before CSRF, the limit, the scope and the route
      // (ADR-005 §9 item 4).
      const changed = expectedSessionMismatch(sessions, c, state.sessionId);
      if (changed !== null) return changed;
      const method = c.req.method;
      if (method !== "GET" && method !== "HEAD" && !csrfOk(sessions, c, state.sessionId))
        return csrfFailed();
      // A person, never an agent: the agent scopes are not in SESSION_SCOPES, so agent-only routes
      // answer 403 forbidden_scope. `keyId` is null: no API key is involved (issue #453).
      principal = {
        orgId: state.session.orgId,
        keyId: null,
        scopes: SESSION_SCOPES,
        userId: state.session.userId,
      };
      bucket = `session:${state.sessionId}`;
    } else {
      const m = /^Bearer (\S+)$/.exec(authorization ?? "");
      if (m?.[1] === undefined) return bearerUnauthorized(c);
      try {
        principal = await verifyApiKey(deps.db, m[1], deps.apiKey);
      } catch (e) {
        if (e instanceof ApiKeyError) return bearerUnauthorized(c);
        throw e;
      }
      // The org is locked by the operator (ADR-005 §2.4): authentication itself fails, for
      // every key, on every route, before the per-credential limit, the scope and the route.
      if (principal.locked !== undefined) return accountLocked();
      bucket = `key:${principal.keyId}`;
    }

    // Per-credential limit: after authentication, before the scope and the route (ADR-005 §2.5).
    const count = credentialCounter(deps);
    const now = deps.rateLimit?.clock ?? (() => new Date());
    let hit: RateLimitHit | null = null;
    if (count !== null) {
      const counted = await count(bucket);
      if (counted === "error" || counted === "late") {
        // Which of the two is in the log; the answer is the same either way (fail closed).
        deps.logger?.error(`rate limit: credential counter ${counted}`);
        return refusal("service_unavailable", { "Retry-After": "5" });
      }
      if (!counted.allowed) return tooMany(counted, now());
      hit = counted;
    }

    const scope = scopeOf(principal);
    if (scope === null || !principal.scopes.includes(scope))
      return problemResponse(c, "forbidden_scope", {
        detail: scope === null ? "this key cannot use this route" : `requires scope ${scope}`,
      });
    c.set("auth", principal);
    await next();
    // The narrowest bucket that applied names the answer's limit: this one, over the per-IP one.
    if (hit !== null) {
      for (const [name, value] of Object.entries(rateLimitHeaders(hit, now())))
        c.header(name, value);
    }
    return undefined;
  };
}

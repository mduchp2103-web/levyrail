// The gate of a route that only a signed-in person may call (docs/api-spec-v1.md §6.1): a session
// cookie and, on every method, the CSRF header. Shared by the session-only routes of C1 so the
// order of the checks is written once.
import { ApiKeyError, verifyApiKey } from "@levyrail/db";
import type { Context } from "hono";
import { type Env, credentialLimit } from "../auth.js";
import {
  type SessionState,
  accountLocked,
  ambiguousCredentials,
  csrfFailed,
  csrfOk,
  expectedSessionMismatch,
  readSession,
  sessionCookiePresent,
  sessionRequired,
  unauthorized,
} from "../auth/session.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";

export type ActiveSession = Extract<SessionState, { kind: "active" }>;

/**
 * The session of the request, or the answer that refuses it. A key is never enough: an agent
 * key is `wrong_principal_kind`, a person's key `session_required`, and a key that is not one is
 * `401` like anywhere else. CSRF is asked of every method, a read too. Then the per-session limit,
 * counted once here and nowhere else (ADR-005 §2.5; spec §6.3b: credential, CSRF, limits, scope,
 * role, body): a route behind this gate must not call `credentialLimit` itself, or it counts twice.
 * Without the session dependency nobody can be signed in: the route exists and refuses everyone.
 */
export function signedInGate(
  deps: ApiDeps,
): (c: Context<Env>) => Promise<ActiveSession | Response> {
  const sessions =
    deps.session === undefined ? null : { db: deps.db, sessionSecret: deps.session.sessionSecret };
  return async (c) => {
    const authorization = c.req.header("Authorization");
    if (authorization !== undefined) {
      if (sessions !== null && sessionCookiePresent(c)) return ambiguousCredentials();
      const m = /^Bearer (\S+)$/.exec(authorization);
      const bearer = () => problemResponse(c, "unauthorized", {}, { "WWW-Authenticate": "Bearer" });
      if (m?.[1] === undefined) return bearer();
      try {
        const key = await verifyApiKey(deps.db, m[1], deps.apiKey);
        if (key.locked !== undefined) return accountLocked();
        return key.userId === undefined
          ? problemResponse(c, "wrong_principal_kind", { detail: "needs a signed-in person" })
          : sessionRequired();
      } catch (e) {
        if (e instanceof ApiKeyError) return bearer();
        throw e;
      }
    }
    if (sessions === null) return unauthorized({ kind: "none" });
    const state = await readSession(sessions, c);
    if (state.kind !== "active") return unauthorized(state);
    const changed = expectedSessionMismatch(sessions, c, state.sessionId);
    if (changed !== null) return changed;
    if (!csrfOk(sessions, c, state.sessionId)) return csrfFailed();
    return (await credentialLimit(deps, `session:${state.sessionId}`)) ?? state;
  };
}

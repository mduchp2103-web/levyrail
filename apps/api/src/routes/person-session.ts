// The caller of a session-only route: a person of the org, from the session cookie and nothing else
// (docs/api-spec-v1.md §6.1; the same rules as the connector account routes of §6.6a). The org and
// the user come from the session, never from the request (hard rule 2).
import { ApiKeyError, verifyApiKey } from "@levyrail/db";
import type { Context } from "hono";
import { type Env, credentialLimit } from "../auth.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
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

export type ActiveSession = Extract<SessionState, { kind: "active" }>;

/**
 * The session of the request, or the answer that refuses it. A key is never enough: an agent key
 * is `403 wrong_principal_kind`, a person's key `403 session_required`, and a key that is not one
 * is `401` like anywhere else; a cookie and a key together are `400`. Without the session
 * dependency nobody can be signed in: the routes exist and refuse everyone.
 *
 * `csrf` asks for the CSRF header as well: every write does (§6.1); a read of this kind does not.
 * Then the per-session limit, counted once here and nowhere else (ADR-005 §2.5; spec §6.3b:
 * credential, CSRF, limits, scope, role, body): a route that reads its session through this
 * function must not call `credentialLimit` itself, or it counts twice.
 */
export async function signedInPerson(
  c: Context<Env>,
  deps: ApiDeps,
  options: { readonly csrf: boolean },
): Promise<ActiveSession | Response> {
  const sessions =
    deps.session === undefined ? null : { db: deps.db, sessionSecret: deps.session.sessionSecret };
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
  if (options.csrf && !csrfOk(sessions, c, state.sessionId)) return csrfFailed();
  return (await credentialLimit(deps, `session:${state.sessionId}`)) ?? state;
}

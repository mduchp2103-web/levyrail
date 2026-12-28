import { PROBLEM_BASE, PROBLEM_CONTENT_TYPE, problem } from "@levyrail/contracts";
import {
  type Db,
  type ResolvedSession,
  organizations,
  resolveSession,
  revokeSession,
  sessionEmail,
  users,
  withOrg,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import type { Context, Hono, MiddlewareHandler } from "hono";
import {
  CSRF_HEADER,
  SESSION_COOKIE,
  clearedCookies,
  csrfMatches,
  openSession,
  readCookie,
  safeEqual,
  sessionCookies,
  sessionTag,
} from "./session-cookie.js";
import { nameOrNull } from "./identity.js";

/**
 * A route that replaced the request's session (the client switch, ADR-005 §12 item 3): its answer
 * names the new session, not the one the cookie named.
 */
export function answerNamesSession(c: Context, sessionSecret: string, sessionId: string): void {
  tagOfRequest.set(c.req.raw, sessionTag(sessionSecret, sessionId));
}

/** The session tag on answers, and the optional tag a write expects (ADR-005 §9). */
export const SESSION_TAG_HEADER = "Levyrail-Session";
export const EXPECTED_SESSION_HEADER = "Levyrail-Expected-Session";

/**
 * The tag of the live session each request named (ADR-005 §9 item 2), noted by `readSession`
 * and written onto the answer by `sessionTagOnAnswers`. Keyed by the request, so it lives for
 * that request only and no route can forget it or set it for a session it did not read.
 */
const tagOfRequest = new WeakMap<Request, string>();

/**
 * Middleware for `/v1/*`: whatever the status, an answer to a request whose session cookie named
 * a live session (active or locked) carries `Levyrail-Session: <tag>`. A request with no cookie,
 * an invalid one, or an API key has no tag to carry (ADR-005 §9 item 2).
 */
export function sessionTagOnAnswers(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    // Not under /v1/owner/ (ADR-005 §18): a tag on the 404 of that path would tell the owner's session
    // from a stranger's.
    if (c.req.path.startsWith("/v1/owner/")) return;
    const tag = tagOfRequest.get(c.req.raw);
    if (tag !== undefined) c.res.headers.set(SESSION_TAG_HEADER, tag);
  };
}

/** What the session routes need (ADR-005 §2.3). */
export interface SessionDeps {
  /** The tenant pool: `resolve_session` and `revoke_session` belong to `levyrail_app`. */
  readonly db: Db;
  /** `LEVYRAIL_SESSION_SECRET`, at least 32 bytes. */
  readonly sessionSecret: string;
}

export type SessionState =
  /** The request carries no session cookie at all. */
  | { readonly kind: "none" }
  /**
   * A session cookie is present but is not a live session: malformed, wrongly signed, sent
   * twice, unknown, expired or revoked. One state for all of them; the answer is 401 with the
   * cookies cleared. It must never be treated as "none" and fall through to another credential.
   */
  | { readonly kind: "invalid" }
  /**
   * A live session of an org the operator has locked (ADR-005 §2.4): every route answers
   * `403 account_locked`. Its own state, so that no caller can read it as "active"; the session
   * may still be ended (`DELETE /v1/session`).
   */
  | { readonly kind: "locked"; readonly sessionId: string; readonly orgId: string }
  | {
      readonly kind: "active";
      readonly sessionId: string;
      /**
       * Hash of the cookie's secret: with the id, the credential the session functions take.
       * It lives for the request only: never log, serialise or `c.set` this state.
       */
      readonly secretHash: string;
      readonly session: ResolvedSession;
    };

/** True when the `Cookie` header names the session cookie at least once, whatever its value. */
function namesSessionCookie(header: string | undefined): boolean {
  if (header === undefined) return false;
  return header.split(";").some((part) => {
    const eq = part.indexOf("=");
    return (eq < 0 ? part : part.slice(0, eq)).trim() === SESSION_COOKIE;
  });
}

/** True when the request names the session cookie at all (whatever its value). */
export const sessionCookiePresent = (c: Context): boolean =>
  namesSessionCookie(c.req.header("Cookie"));

/**
 * Reads the session of a request. The signature is checked first, so a forged cookie costs no
 * database work; then the database decides (id and secret hash must both match, and `active` is
 * judged on its clock). The tenant of the request is the session's org, never anything sent.
 */
export async function readSession(deps: SessionDeps, c: Context): Promise<SessionState> {
  const header = c.req.header("Cookie");
  if (!namesSessionCookie(header)) return { kind: "none" };
  const opened = openSession(deps.sessionSecret, readCookie(header, SESSION_COOKIE) ?? undefined);
  if (opened === null) return { kind: "invalid" };
  const session = await resolveSession(deps.db, opened.sessionId, opened.secretHash);
  if (session === null || !session.active) return { kind: "invalid" };
  // Read with the session on every request (no cache): the lock holds from the next request.
  // Anything but an absent flag is a lock (the database layer sets it unless the answer is a plain false).
  tagOfRequest.set(c.req.raw, sessionTag(deps.sessionSecret, opened.sessionId));
  if (session.locked !== undefined)
    return { kind: "locked", sessionId: opened.sessionId, orgId: session.orgId };
  return { kind: "active", sessionId: opened.sessionId, secretHash: opened.secretHash, session };
}

/** True when a write carries this session's CSRF token (signed double submit). */
export function csrfOk(deps: SessionDeps, c: Context, sessionId: string): boolean {
  return csrfMatches(deps.sessionSecret, sessionId, c.req.header(CSRF_HEADER));
}

/**
 * `409 session_changed` (ADR-005 §9 item 4): a write named another session's tag than the one its
 * cookie holds, so it is not done. Not retryable: the page must ask `GET /v1/session` again. The
 * answer carries the tag of the session that was found (`sessionTagOnAnswers`).
 */
export const sessionChanged = (): Response => {
  const p = problem("session_changed");
  return new Response(JSON.stringify(p), {
    status: p.status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, "Cache-Control": "no-store" },
  });
};

/**
 * A write that sends `Levyrail-Expected-Session` must send this session's tag (compared in
 * constant time; an empty or malformed value is a mismatch). Without the header, or on GET and
 * HEAD (the dashboard drops a read whose answer names another tag), nothing is checked. Run it
 * after the session is read and the lock answered, before CSRF, the limit, the scope and the
 * route. The header only ever makes a request fail; the tenant stays the cookie's (hard rule 2).
 */
export function expectedSessionMismatch(
  deps: SessionDeps,
  c: Context,
  sessionId: string,
): Response | null {
  const expected = c.req.header(EXPECTED_SESSION_HEADER);
  if (expected === undefined || c.req.method === "GET" || c.req.method === "HEAD") return null;
  return safeEqual(expected, sessionTag(deps.sessionSecret, sessionId)) ? null : sessionChanged();
}

const NO_STORE = { "Cache-Control": "no-store" };

function withCleared(res: Response): Response {
  for (const cookie of clearedCookies()) res.headers.append("Set-Cookie", cookie);
  return res;
}

/** `403 account_locked` (ADR-005 §2.4): the org is locked by the operator. No cookie is set or cleared. */
export function accountLocked(): Response {
  const p = problem("account_locked");
  return new Response(JSON.stringify(p), {
    status: p.status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, ...NO_STORE },
  });
}

/**
 * The refusal of a request whose session is not active: 401 for "no session" and "not a live
 * session" alike (the latter also clears the cookies), `403 account_locked` for a locked org.
 */
export function unauthorized(state: SessionState): Response {
  if (state.kind === "locked") return accountLocked();
  const p = problem("unauthorized");
  const res = new Response(JSON.stringify(p), {
    status: p.status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, ...NO_STORE },
  });
  return state.kind === "invalid" ? withCleared(res) : res;
}

/**
 * Codes of ADR-005 that the shared problem table does not hold yet (issue #261, C1). Same RFC
 * 9457 shape as `problem()`, so nothing changes for a client when they move there.
 */
function localProblem(
  code: "csrf_failed" | "ambiguous_credentials" | "session_required" | "key_limit_reached",
  status: number,
  title: string,
) {
  return new Response(
    JSON.stringify({ type: PROBLEM_BASE + code, title, status, code, retryable: false }),
    { status, headers: { "Content-Type": PROBLEM_CONTENT_TYPE, ...NO_STORE } },
  );
}
export const csrfFailed = () => localProblem("csrf_failed", 403, "Missing or wrong CSRF token");
export const ambiguousCredentials = () =>
  localProblem(
    "ambiguous_credentials",
    400,
    "Send either a session cookie or an API key, not both",
  );

export const keyLimitReached = () =>
  localProblem(
    "key_limit_reached",
    409,
    "The organization has its maximum number of live API keys",
  );

export const sessionRequired = () =>
  localProblem("session_required", 403, "This route needs a signed-in user, not an API key");

/** What an answer about a session shows of its person and org (`GET /v1/session`, sign-in, switch). */
export interface SessionView {
  readonly user: { id: string; display_name: string | null; email: string };
  readonly org: { id: string; name: string };
}

/**
 * The user, org and address of a live session, read as the session's own org: RLS shows this
 * user and this org and nothing else. The address lives in `people`, which the tenant role cannot
 * read: the database gives it for this session's own credential only (#321), as its own statement
 * on the pool. Null when the user or the org is not visible or the session ended since it was
 * resolved.
 */
export async function readSessionView(
  db: Db,
  s: { sessionId: string; secretHash: string; orgId: string; userId: string },
): Promise<SessionView | null> {
  const who = await withOrg(db, s.orgId, async (tx) => {
    const [user] = await tx
      .select({ id: users.id, displayName: users.displayName })
      .from(users)
      .where(eq(users.id, s.userId));
    const [org] = await tx
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, s.orgId));
    return { user, org };
  });
  if (who.user === undefined || who.org === undefined) return null;
  const email = await sessionEmail(db, s.sessionId, s.secretHash);
  if (email === null) return null;
  return {
    user: { id: who.user.id, display_name: nameOrNull(who.user.displayName), email },
    org: { id: who.org.id, name: who.org.name },
  };
}

/** The absolute life of a session: 8 hours, no renewal (ADR-005 §2.3). */
export const SESSION_TTL_SECONDS = 8 * 3600;

/**
 * The headers of an answer that hands out a new session (sign-in, client switch): no-store, the
 * session's tag (ADR-005 §9 item 2) and both cookies, which live as long as the session has left,
 * never longer than 8 hours, whatever the two clocks say.
 */
export function newSessionHeaders(
  sessionSecret: string,
  s: { sessionId: string; secret: string; expiresAt: Date },
): Headers {
  const left = Math.floor((s.expiresAt.getTime() - Date.now()) / 1000);
  const maxAge = Math.min(SESSION_TTL_SECONDS, Math.max(1, left));
  const headers = new Headers({
    "Content-Type": "application/json",
    ...NO_STORE,
    [SESSION_TAG_HEADER]: sessionTag(sessionSecret, s.sessionId),
  });
  for (const cookie of sessionCookies(sessionSecret, s.sessionId, s.secret, maxAge))
    headers.append("Set-Cookie", cookie);
  return headers;
}

/**
 * These routes are session only (ADR-005 §2.12). An `Authorization` header next to a session
 * cookie is two credentials → 400; an `Authorization` header alone is a key on a session-only
 * route → 403 `session_required`. Null: go on.
 */
export function refuseKey(c: Context): Response | null {
  if (c.req.header("Authorization") === undefined) return null;
  return namesSessionCookie(c.req.header("Cookie")) ? ambiguousCredentials() : sessionRequired();
}

/**
 * `GET /v1/session` and `DELETE /v1/session` (ADR-005 §2.3). Both are for the dashboard and
 * take the session cookie only (`refuseKey`).
 */
export function registerSessionRoutes(app: Hono, deps: SessionDeps): void {
  if (Buffer.byteLength(deps.sessionSecret, "utf8") < 32)
    throw new RangeError("LEVYRAIL_SESSION_SECRET must be at least 32 bytes");

  app.get("/v1/session", async (c) => {
    const refused = refuseKey(c);
    if (refused !== null) return refused;
    const state = await readSession(deps, c);
    if (state.kind !== "active") return unauthorized(state);
    const { session } = state;
    const who = await readSessionView(deps.db, {
      sessionId: state.sessionId,
      secretHash: state.secretHash,
      orgId: session.orgId,
      userId: session.userId,
    });
    if (who === null) return unauthorized({ kind: "invalid" });
    return new Response(
      JSON.stringify({
        ...who,
        expires_at: session.expiresAt.toISOString(),
        // A locked org's session never gets here: it is answered `403 account_locked` above
        // (spec §6.1: every key and session). The field stays in the contract.
        locked: false,
      }),
      { status: 200, headers: { "Content-Type": "application/json", ...NO_STORE } },
    );
  });

  app.delete("/v1/session", async (c) => {
    const refused = refuseKey(c);
    if (refused !== null) return refused;
    const state = await readSession(deps, c);
    // Signing out of nothing is done already: 204 and cleared cookies, never an error that
    // would tell a live session from a dead one.
    if (state.kind !== "active" && state.kind !== "locked")
      return withCleared(new Response(null, { status: 204, headers: NO_STORE }));
    // Another tab's sign-out must not end this one's session (ADR-005 §9 item 4).
    const changed = expectedSessionMismatch(deps, c, state.sessionId);
    if (changed !== null) return changed;
    // A write with a session needs the CSRF token: another site cannot sign the user out.
    if (!csrfOk(deps, c, state.sessionId)) return csrfFailed();
    // A locked org's person may still sign out: ending a session opens nothing.
    const orgId = state.kind === "active" ? state.session.orgId : state.orgId;
    await withOrg(deps.db, orgId, (tx) => revokeSession(tx, state.sessionId));
    return withCleared(new Response(null, { status: 204, headers: NO_STORE }));
  });
}

import { PROBLEM_BASE, PROBLEM_CONTENT_TYPE, problem } from "@levyrail/contracts";
import { VerifyRequest } from "@levyrail/contracts/api";
import {
  type Db,
  ACCOUNT_LOCKED,
  SIGNUP_THROTTLED,
  organizations,
  revokeSession,
  sessionEmail,
  signInWithMagicLink,
  users,
  withOrg,
} from "@levyrail/db";
import { sha256Hex } from "@levyrail/oauth-core";
import { eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { readBounded } from "../routes/actions.js";
import { clientIp, keyedHash, nameOrNull, tokenHash } from "./identity.js";
import {
  createCounter,
  ipSubject,
  nodeSocketAddress,
  positiveInt,
  refusal,
  tooMany,
} from "./rate-limit.js";
import { OAUTH_COOKIE_CLEAR, oauthCookie } from "./oauth-login.js";
import { SESSION_TAG_HEADER, accountLocked } from "./session.js";
import { csrfToken, newSessionSecret, sessionCookies, sessionTag } from "./session-cookie.js";

/** What the verify route needs (ADR-005 §2.1–§2.3, §2.5, ADR-005a). */
export interface VerifyDeps {
  /** The auth pool (`levyrail_auth` only): `sign_in_with_magic_link` is not executable elsewhere. */
  readonly authDb: Db;
  /**
   * The tenant pool: reads the new session's user, org and address for the answer, ends a session
   * that could not be answered, and counts the per-IP verify limit (`rate_limit_hit` is not
   * executable by the auth role).
   */
  readonly db: Db;
  /** `LEVYRAIL_SESSION_SECRET`, at least 32 bytes. */
  readonly sessionSecret: string;
  /** `LEVYRAIL_IP_HASH_KEY`, at least 32 bytes. */
  readonly ipHashKey: string;
  /** `LEVYRAIL_TRUSTED_PROXY_HOPS` (default 0). */
  readonly trustedProxyHops?: number;
  /** `LEVYRAIL_RL_VERIFY_IP_PER_HOUR` (default 30): verifications per client per hour. */
  readonly verifyIpPerHour?: number;
  /** `LEVYRAIL_SIGNUPS_PER_IP_DAY`. */
  readonly signupsPerIpDay: number;
  /** `LEVYRAIL_FREE_BUDGET_MICROS`, a bigint. */
  readonly freeBudgetMicros: bigint;
  /** Budget for one counter write, ms (default 2 000). */
  readonly hitTimeoutMs?: number;
  readonly logger?: { error(message: string, error?: unknown): void };
  readonly socketAddress?: (c: Context) => string | undefined;
}

/** The session lives 8 hours, absolute, no renewal (ADR-005 §2.3). */
const SESSION_TTL_SECONDS = 8 * 3600;
const HOUR = 3600;
const MAX_BODY = 4 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };

const problemResponse = (
  status: number,
  code: string,
  title: string,
  retryable: boolean,
  extra: Record<string, string> = {},
) =>
  new Response(JSON.stringify({ type: `${PROBLEM_BASE}${code}`, title, status, code, retryable }), {
    status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, ...NO_STORE, ...extra },
  });

/** One answer for an unknown, expired, used or malformed token. */
const invalidToken = () =>
  problemResponse(400, "invalid_token", "The sign-in link is not valid", false);

/** The database or the tenant pool could not answer; nothing was consumed. Try again. */
const unavailable = () => refusal("service_unavailable", { "Retry-After": "5" });

const badRequest = (detail: string) => {
  const p = problem("validation_failed", { detail });
  return new Response(JSON.stringify(p), {
    status: p.status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, ...NO_STORE },
  });
};

/** The SQLSTATE of a database error, through driver wrappers; never its message. */
function sqlState(e: unknown): string | undefined {
  let x: unknown = e;
  for (let depth = 0; depth < 8 && typeof x === "object" && x !== null; depth++) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    x = (x as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Seconds until the next UTC midnight: when the daily sign-up throttle opens again. */
const untilUtcMidnight = (now: Date): number =>
  Math.max(
    1,
    Math.ceil(
      (Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) - now.getTime()) /
        1000,
    ),
  );

/**
 * `POST /v1/auth/magic-link/verify` (ADR-005 §2.1). The token is consumed, the account created
 * when the address is new, and the session made, in one statement of the database. Only after
 * that statement has committed are the cookies set and anything derived from the address read.
 * Unknown, expired, used and malformed tokens are one `400 invalid_token`. No credential. The
 * route counts its own per-IP hourly limit before it touches the auth pool (§2.5).
 *
 * A person whose account is locked by the operator (§2.1, §2.4) gets `403 account_locked` and no
 * cookie: `sign_in_with_magic_link` raises `ACCOUNT_LOCKED` before it writes anything, so the
 * token is kept and works again after an unlock.
 */
export function registerMagicLinkVerify(app: Hono, deps: VerifyDeps): void {
  if (Buffer.byteLength(deps.sessionSecret, "utf8") < 32)
    throw new RangeError("LEVYRAIL_SESSION_SECRET must be at least 32 bytes");
  if (Buffer.byteLength(deps.ipHashKey, "utf8") < 32)
    throw new RangeError("LEVYRAIL_IP_HASH_KEY must be at least 32 bytes");
  const hops = positiveInt("trustedProxyHops", deps.trustedProxyHops ?? 0, 0);
  positiveInt("signupsPerIpDay", deps.signupsPerIpDay);
  if (deps.freeBudgetMicros < 1n) throw new RangeError("freeBudgetMicros must be positive");
  const socketAddress = deps.socketAddress ?? nodeSocketAddress;
  // One counter for the route: it remembers refusals, so a flooding client costs no database
  // work after the first refusal.
  const countVerify = createCounter(deps.db, {
    windowSeconds: HOUR,
    max: positiveInt("verifyIpPerHour", deps.verifyIpPerHour ?? 30),
    budgetMs: positiveInt("hitTimeoutMs", deps.hitTimeoutMs ?? 2_000),
    clock: () => new Date(),
  });

  app.post("/v1/auth/magic-link/verify", async (c) => {
    if (c.req.header("Authorization") !== undefined)
      return badRequest("this route takes no credential");
    if (!/^application\/json\s*(;|$)/i.test(c.req.header("Content-Type") ?? ""))
      return badRequest("Content-Type must be application/json");
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY)
      return badRequest("body too large");
    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return badRequest("body too large");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return badRequest("body is not JSON");
    }
    // Strict: a body naming a tenant, a user or anything else is refused (hard rule 2).
    const parsed = VerifyRequest.safeParse(body);
    if (!parsed.success) return badRequest("expected only token");

    const ip = clientIp(c.req.header("X-Forwarded-For"), socketAddress(c), hops);
    if (ip === null) {
      deps.logger?.error("magic link verify: client address unavailable");
      return unavailable();
    }
    // The per-IP hourly limit, before any auth-pool work: every guess costs a statement.
    const hit = await countVerify(`verify_ip:${keyedHash(deps.ipHashKey, "ip", ipSubject(ip))}`);
    if (hit === "error" || hit === "late") {
      deps.logger?.error("magic link verify: rate-limit counter unavailable");
      return unavailable();
    }
    if (!hit.allowed) return tooMany(hit, new Date(), HOUR);

    // A malformed token is the same answer as an unknown one.
    const hash = tokenHash(parsed.data.token);
    if (hash === null) return invalidToken();

    // A token minted by a provider's callback verifies only in that browser (ADR-011 §2.2): the
    // cookie it set goes in as its hash, or nothing. A real magic link ignores it.
    const binding = oauthCookie(c.req.header("Cookie"));
    const { secret, secretHash } = newSessionSecret();
    let signedIn: Awaited<ReturnType<typeof signInWithMagicLink>>;
    try {
      signedIn = await deps.authDb.transaction(
        (tx) =>
          signInWithMagicLink(tx, {
            tokenHash: hash,
            sessionSecretHash: secretHash,
            ipHmac: keyedHash(deps.ipHashKey, "ip", ip),
            sessionTtlSeconds: SESSION_TTL_SECONDS,
            signupsPerIpDay: deps.signupsPerIpDay,
            budgetLimitMicros: deps.freeBudgetMicros,
            budgetCurrency: "USD",
            ...(binding === undefined ? {} : { bindingHash: sha256Hex(binding) }),
          }),
        { isolationLevel: "read committed" },
      );
    } catch (e) {
      const state = sqlState(e);
      // Nothing was written and the token is still valid: the person may retry tomorrow. The
      // answer names this bucket's limit, so the outer per-IP limiter adds none of its own.
      if (state === SIGNUP_THROTTLED) {
        const reset = String(untilUtcMidnight(new Date()));
        return refusal("rate_limited", {
          "Retry-After": reset,
          "RateLimit-Limit": String(deps.signupsPerIpDay),
          "RateLimit-Remaining": "0",
          "RateLimit-Reset": reset,
        });
      }
      // Locked by the operator: no session, no cookie; nothing was written, the token is kept.
      if (state === ACCOUNT_LOCKED) return accountLocked();
      // A serialization failure or deadlock rolled everything back: the token is still valid.
      // Say "try again", not "invalid": the person must not give up on a working link.
      // Never the error itself: its detail can hold the address and the hashes.
      deps.logger?.error(`magic link verify: database error ${state ?? "unknown"}`);
      return unavailable();
    }
    if (signedIn === null) return invalidToken();

    // The session is committed. Read what the answer shows, as the session's own org.
    try {
      const who = await withOrg(deps.db, signedIn.orgId, async (tx) => {
        const [user] = await tx
          .select({ id: users.id, displayName: users.displayName })
          .from(users)
          .where(eq(users.id, signedIn.userId));
        const [org] = await tx
          .select({ id: organizations.id, name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, signedIn.orgId));
        return { user, org };
      });
      const email = await sessionEmail(deps.db, signedIn.sessionId, secretHash);
      if (who.user === undefined || who.org === undefined || email === null)
        throw new Error("the new session could not be read");
      // Never longer than the session's life, whatever the two clocks say.
      const left = Math.floor((signedIn.expiresAt.getTime() - Date.now()) / 1000);
      const maxAge = Math.min(SESSION_TTL_SECONDS, Math.max(1, left));
      // The tag of the new session, so the page knows which session it holds (ADR-005 §9 item 2).
      const headers = new Headers({
        "Content-Type": "application/json",
        ...NO_STORE,
        [SESSION_TAG_HEADER]: sessionTag(deps.sessionSecret, signedIn.sessionId),
      });
      for (const cookie of sessionCookies(deps.sessionSecret, signedIn.sessionId, secret, maxAge))
        headers.append("Set-Cookie", cookie);
      // The binding has done its work (ADR-011 §2.2).
      if (binding !== undefined) headers.append("Set-Cookie", OAUTH_COOKIE_CLEAR);
      return new Response(
        JSON.stringify({
          user: { id: who.user.id, display_name: nameOrNull(who.user.displayName), email },
          org: { id: who.org.id, name: who.org.name },
          csrf_token: csrfToken(deps.sessionSecret, signedIn.sessionId),
          expires_at: signedIn.expiresAt.toISOString(),
        }),
        { status: 200, headers },
      );
    } catch (e) {
      deps.logger?.error(`magic link verify: reading the new session failed ${sqlState(e) ?? ""}`);
      // The token is spent and its session secret existed only here: nobody can use that
      // session. End it, best effort, and say so: the person asks for a new link.
      try {
        const orgId = signedIn.orgId;
        await withOrg(deps.db, orgId, (tx) => revokeSession(tx, signedIn.sessionId));
      } catch {
        deps.logger?.error("magic link verify: could not end the unused session");
      }
      return problemResponse(
        503,
        "service_unavailable",
        "Sign-in could not be completed; ask for a new link",
        false,
      );
    }
  });
}

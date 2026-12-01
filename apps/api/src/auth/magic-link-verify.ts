import { PROBLEM_BASE, PROBLEM_CONTENT_TYPE, problem } from "@levyrail/contracts";
import { VerifyRequest } from "@levyrail/contracts/api";
import {
  type Db,
  SIGNUP_THROTTLED,
  organizations,
  sessionEmail,
  signInWithMagicLink,
  users,
  withOrg,
} from "@levyrail/db";
import { eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { readBounded } from "../routes/actions.js";
import { clientIp, keyedHash, tokenHash } from "./identity.js";
import { nodeSocketAddress, refusal } from "./rate-limit.js";
import { csrfToken, newSessionSecret, sessionCookies } from "./session-cookie.js";

/** What the verify route needs (ADR-005 §2.1–§2.3, ADR-005a). */
export interface VerifyDeps {
  /** The auth pool (`levyrail_auth` only): `sign_in_with_magic_link` is not executable elsewhere. */
  readonly authDb: Db;
  /** The tenant pool: it reads the new session's user, org and address for the answer. */
  readonly db: Db;
  /** `LEVYRAIL_SESSION_SECRET`, at least 32 bytes. */
  readonly sessionSecret: string;
  /** `LEVYRAIL_IP_HASH_KEY`, at least 32 bytes. */
  readonly ipHashKey: string;
  /** `LEVYRAIL_TRUSTED_PROXY_HOPS` (default 0). */
  readonly trustedProxyHops?: number;
  /** `LEVYRAIL_SIGNUPS_PER_IP_DAY`. */
  readonly signupsPerIpDay: number;
  /** `LEVYRAIL_FREE_BUDGET_MICROS`, a bigint. */
  readonly freeBudgetMicros: bigint;
  readonly logger?: { error(message: string, error?: unknown): void };
  readonly socketAddress?: (c: Context) => string | undefined;
}

/** The session lives 8 hours, absolute, no renewal (ADR-005 §2.3). */
const SESSION_TTL_SECONDS = 8 * 3600;
const MAX_BODY = 4 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };

const problemResponse = (status: number, code: string, title: string, retryable: boolean) =>
  new Response(JSON.stringify({ type: `${PROBLEM_BASE}${code}`, title, status, code, retryable }), {
    status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, ...NO_STORE },
  });

/** One answer for an unknown, expired, used or malformed token, and for a lost race. */
const invalidToken = () =>
  problemResponse(400, "invalid_token", "The sign-in link is not valid", false);

const generic = (code: "validation_failed" | "service_unavailable", detail: string) => {
  const p = problem(code, { detail });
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
 * Unknown, expired, used, malformed and raced tokens are one `400 invalid_token`. No credential;
 * the per-IP limit of `/v1` already counted this request.
 */
export function registerMagicLinkVerify(app: Hono, deps: VerifyDeps): void {
  if (Buffer.byteLength(deps.sessionSecret, "utf8") < 32)
    throw new RangeError("LEVYRAIL_SESSION_SECRET must be at least 32 bytes");
  if (Buffer.byteLength(deps.ipHashKey, "utf8") < 32)
    throw new RangeError("LEVYRAIL_IP_HASH_KEY must be at least 32 bytes");
  const hops = deps.trustedProxyHops ?? 0;
  const socketAddress = deps.socketAddress ?? nodeSocketAddress;

  app.post("/v1/auth/magic-link/verify", async (c) => {
    if (c.req.header("Authorization") !== undefined)
      return generic("validation_failed", "this route takes no credential");
    if (!/^application\/json\s*(;|$)/i.test(c.req.header("Content-Type") ?? ""))
      return generic("validation_failed", "Content-Type must be application/json");
    if (Number(c.req.header("Content-Length") ?? "0") > MAX_BODY)
      return generic("validation_failed", "body too large");
    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return generic("validation_failed", "body too large");
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return generic("validation_failed", "body is not JSON");
    }
    // Strict: a body naming a tenant, a user or anything else is refused (hard rule 2).
    const parsed = VerifyRequest.safeParse(body);
    if (!parsed.success) return generic("validation_failed", "expected only token");
    // A malformed token is the same answer as an unknown one.
    const hash = tokenHash(parsed.data.token);
    if (hash === null) return invalidToken();

    const ip = clientIp(c.req.header("X-Forwarded-For"), socketAddress(c), hops);
    if (ip === null) {
      deps.logger?.error("magic link verify: client address unavailable");
      return generic("service_unavailable", "try again later");
    }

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
          }),
        { isolationLevel: "read committed" },
      );
    } catch (e) {
      const state = sqlState(e);
      // Nothing was written and the token is still valid: the person may retry tomorrow.
      if (state === SIGNUP_THROTTLED)
        return refusal("rate_limited", { "Retry-After": String(untilUtcMidnight(new Date())) });
      // A lost race on the token row is the same answer as a used token.
      if (state === "40001" || state === "40P01") return invalidToken();
      // Never the error itself: its detail can hold the address and the hashes.
      deps.logger?.error(`magic link verify: database error ${state ?? "unknown"}`);
      return generic("service_unavailable", "try again later");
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
        return generic("service_unavailable", "try again later");
      const maxAge = Math.max(1, Math.floor((signedIn.expiresAt.getTime() - Date.now()) / 1000));
      const headers = new Headers({ "Content-Type": "application/json", ...NO_STORE });
      for (const cookie of sessionCookies(deps.sessionSecret, signedIn.sessionId, secret, maxAge))
        headers.append("Set-Cookie", cookie);
      return new Response(
        JSON.stringify({
          user: { id: who.user.id, display_name: who.user.displayName, email },
          org: { id: who.org.id, name: who.org.name },
          csrf_token: csrfToken(deps.sessionSecret, signedIn.sessionId),
          expires_at: signedIn.expiresAt.toISOString(),
        }),
        { status: 200, headers },
      );
    } catch (e) {
      deps.logger?.error(`magic link verify: reading the new session failed ${sqlState(e) ?? ""}`);
      return generic("service_unavailable", "try again later");
    }
  });
}

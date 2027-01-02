import { PROBLEM_BASE, PROBLEM_CONTENT_TYPE, problem } from "@levyrail/contracts";
import { VerifyRequest } from "@levyrail/contracts/api";
import {
  type Db,
  type SignedIn,
  ACCOUNT_LOCKED,
  SIGNUP_THROTTLED,
  revokeSession,
  signInWithMagicLink,
  withOrg,
} from "@levyrail/db";
import { sha256Hex } from "@levyrail/oauth-core";
import type { Context, Hono } from "hono";
import { readBounded } from "../routes/actions.js";
import { keyedHash, tokenHash } from "./identity.js";
import {
  createCounter,
  ipSubject,
  ipSubjectHash,
  nodeSocketAddress,
  positiveInt,
  refusal,
  tooMany,
} from "./rate-limit.js";
import { OAUTH_COOKIE_CLEAR, oauthCookie } from "./oauth-login.js";
import {
  SESSION_TTL_SECONDS,
  accountLocked,
  newSessionHeaders,
  readSessionView,
} from "./session.js";
import { csrfToken, newSessionSecret } from "./session-cookie.js";
import {
  NoTimeLeft,
  halfBudgetDeadline,
  limitToDeadline,
  requestStartedAt,
} from "../request-budget.js";
import { sqlState } from "../sql-state.js";
import { requestClientIp } from "./request-address.js";
import type { ClientAddressSource } from "./client-address.js";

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
  /** `LEVYRAIL_CLIENT_ADDRESS_SOURCE` (ADR-005 §13): which address the per-address limits count; default the chain. */
  readonly clientAddress?: ClientAddressSource;
  /** `LEVYRAIL_RL_VERIFY_IP_PER_HOUR` (default 30): verifications per client per hour. */
  readonly verifyIpPerHour?: number;
  /** `LEVYRAIL_SIGNUPS_PER_IP_DAY`. */
  readonly signupsPerIpDay: number;
  /**
   * `false` under `LEVYRAIL_SIGNUPS_ENABLED=existing`: the database is told the limit is 0, which
   * refuses a new address (`LRS01`, nothing written, token kept) and signs a known one in as usual.
   * Default `true`.
   */
  readonly signupsOpen?: boolean;
  /** `LEVYRAIL_FREE_BUDGET_MICROS`, a bigint. */
  readonly freeBudgetMicros: bigint;
  /** Budget for one counter write, ms (default 2 000). */
  readonly hitTimeoutMs?: number;
  /** The request budget, ms (`timeoutMs` of the app; default 10 000): the sign-in statement gets what is left of its first half (ADR-005 §21). */
  readonly timeoutMs?: number;
  readonly logger?: { error(message: string, error?: unknown): void };
  readonly socketAddress?: (c: Context) => string | undefined;
}

export const HOUR = 3600;
export const MAX_BODY = 4 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };

export const problemResponse = (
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
export const unavailable = () => refusal("service_unavailable", { "Retry-After": "5" });

export const badRequest = (detail: string) => {
  const p = problem("validation_failed", { detail });
  return new Response(JSON.stringify(p), {
    status: p.status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, ...NO_STORE },
  });
};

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
 * What a database error of the sign-in statement means for the answer. Shared by the link and
 * the code (ADR-005b §2.2: the same errors, after which nothing was written and the token or the
 * code still works). `label` names the route in the log; never the error itself, whose detail can
 * hold the address and the hashes.
 */
export function signInErrorResponse(
  e: unknown,
  o: {
    readonly signupsOpen: boolean;
    readonly signupsPerIpDay: number;
    readonly label: string;
    readonly logger?: { error(message: string, error?: unknown): void };
  },
): Response {
  const state = sqlState(e);
  // Nothing was written and the token is still valid: the person may retry tomorrow. The
  // answer names this bucket's limit, so the outer per-IP limiter adds none of its own.
  // Sign-ups closed (`existing`): the limit was 0, so this is "no new accounts", not a limit
  // the person can wait out until midnight. The answer of the magic-link request when sign-ups
  // are off; the token is kept, and an existing account is unaffected.
  if (state === SIGNUP_THROTTLED && !o.signupsOpen)
    return refusal("service_unavailable", { "Retry-After": "3600" });
  if (state === SIGNUP_THROTTLED) {
    const reset = String(untilUtcMidnight(new Date()));
    return refusal("rate_limited", {
      "Retry-After": reset,
      "RateLimit-Limit": String(o.signupsPerIpDay),
      "RateLimit-Remaining": "0",
      "RateLimit-Reset": reset,
    });
  }
  // Locked by the operator: no session, no cookie; nothing was written, the token is kept.
  if (state === ACCOUNT_LOCKED) return accountLocked();
  // ADR-005 §21: the statement was not sent, so the same link or code works again.
  if (e instanceof NoTimeLeft) {
    o.logger?.error(`${o.label}: no time left in the request`);
    return unavailable();
  }
  // A serialization failure, a deadlock or the statement's limit (`57014`, ADR-005 §21) rolled everything back: the token is still valid.
  // Say "try again", not "invalid": the person must not give up on a working link.
  // Never the error itself: its detail can hold the address and the hashes.
  o.logger?.error(`${o.label}: database error ${state ?? "unknown"}`);
  return unavailable();
}

/**
 * The answer to a sign-in that has committed: read what the page shows as the session's own org,
 * set both cookies and the session tag. When the new session cannot be read, end it (nobody holds
 * its secret) and say so. Shared by the link and the code (ADR-005b §2.2: the same answer and the
 * same cookies).
 */
export async function newSessionResponse(
  deps: Pick<VerifyDeps, "db" | "sessionSecret" | "logger">,
  signedIn: SignedIn,
  secret: string,
  secretHash: string,
  binding: string | undefined,
  label: string,
  /** What the person asks for again when the new session cannot be read: the link's text or the code's. */
  askFor: "link" | "e-mail" = "link",
): Promise<Response> {
  // The session is committed. Read what the answer shows, as the session's own org.
  try {
    const who = await readSessionView(deps.db, {
      sessionId: signedIn.sessionId,
      secretHash,
      orgId: signedIn.orgId,
      userId: signedIn.userId,
    });
    if (who === null) throw new Error("the new session could not be read");
    // Both cookies and the tag of the new session, so the page knows which session it holds
    // (ADR-005 §9 item 2).
    const headers = newSessionHeaders(deps.sessionSecret, {
      sessionId: signedIn.sessionId,
      secret,
      expiresAt: signedIn.expiresAt,
    });
    // The binding has done its work (ADR-011 §2.2).
    if (binding !== undefined) headers.append("Set-Cookie", OAUTH_COOKIE_CLEAR);
    return new Response(
      JSON.stringify({
        ...who,
        csrf_token: csrfToken(deps.sessionSecret, signedIn.sessionId),
        expires_at: signedIn.expiresAt.toISOString(),
      }),
      { status: 200, headers },
    );
  } catch (e) {
    deps.logger?.error(`${label}: reading the new session failed ${sqlState(e) ?? ""}`);
    // The token is spent and its session secret existed only here: nobody can use that
    // session. End it, best effort, and say so: the person asks for a new link.
    try {
      const orgId = signedIn.orgId;
      await withOrg(deps.db, orgId, (tx) => revokeSession(tx, signedIn.sessionId));
    } catch {
      deps.logger?.error(`${label}: could not end the unused session`);
    }
    return problemResponse(
      503,
      "service_unavailable",
      `Sign-in could not be completed; ask for a new ${askFor}`,
      false,
    );
  }
}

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
  const signupsOpen = deps.signupsOpen ?? true;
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
    const deadline = halfBudgetDeadline(requestStartedAt(c), deps.timeoutMs);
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

    const ip = requestClientIp(c, {
      source: deps.clientAddress,
      hops,
      socketAddress: socketAddress(c),
      logger: deps.logger,
    });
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
        async (tx) => {
          await limitToDeadline(tx, deadline);
          return signInWithMagicLink(tx, {
            tokenHash: hash,
            sessionSecretHash: secretHash,
            ipHmac: ipSubjectHash(deps.ipHashKey, ip),
            sessionTtlSeconds: SESSION_TTL_SECONDS,
            signupsPerIpDay: signupsOpen ? deps.signupsPerIpDay : 0,
            budgetLimitMicros: deps.freeBudgetMicros,
            budgetCurrency: "USD",
            ...(binding === undefined ? {} : { bindingHash: sha256Hex(binding) }),
          });
        },
        { isolationLevel: "read committed" },
      );
    } catch (e) {
      return signInErrorResponse(e, {
        signupsOpen,
        signupsPerIpDay: deps.signupsPerIpDay,
        label: "magic link verify",
        ...(deps.logger === undefined ? {} : { logger: deps.logger }),
      });
    }
    if (signedIn === null) return invalidToken();

    return newSessionResponse(deps, signedIn, secret, secretHash, binding, "magic link verify");
  });
}

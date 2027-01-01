// Sign-in with a provider (ADR-011 §2.1, §2.2, §2.6; api-spec §6.2a): `GET /v1/auth/providers`,
// `POST /v1/auth/oauth/{provider}/start` and `GET /v1/auth/oauth/{provider}/callback`. Nothing here
// makes a person or a session. `start` stores a flow (only the hash of its `state`), binds it to
// this browser with the cookie `__Host-levyrail_oauth` = the state, and sends the browser to the
// provider. The PKCE verifier and the OpenID nonce are derived from the state with the session
// secret, so the database holds nothing that completes a flow. The callback checks the cookie
// before anything else, learns who it is from the provider, throws the provider's tokens away and
// mints a one-time sign-in token of the magic-link kind bound to this browser by a fresh cookie;
// the web's callback page then signs in through `POST /v1/auth/magic-link/verify`, the one path.
import { PROBLEM_BASE, PROBLEM_CONTENT_TYPE, problem } from "@levyrail/contracts";
import { AuthProvidersResponse } from "@levyrail/contracts/api";
import { OAuthCallbackQuery } from "@levyrail/contracts/api";
import { oauthBeginLogin, oauthCompleteLogin, oauthLoginFlowLive } from "@levyrail/db";
import {
  type FetchLike,
  LOGIN_PROVIDERS,
  OAuthError,
  type LoginProvider,
  PROVIDERS,
  authorizeUrl,
  flowNonce,
  isLoginProvider,
  MAX_PROVIDER_ANSWER,
  newState,
  pkceChallenge,
  pkceVerifier,
  exchangeCode,
  randomToken,
  readIdentity,
  sameToken,
  sha256Hex,
  textUpTo,
} from "@levyrail/oauth-core";
import type { Context, Hono } from "hono";
import { readBounded } from "../routes/actions.js";
import { keyedHash, newToken, normalizeEmail, tokenHash } from "./identity.js";
import type { AuthDeps } from "./magic-link.js";
import { createCounter, ipSubject, ipSubjectHash, positiveInt, tooMany } from "./rate-limit.js";
import { requestClientIp } from "./request-address.js";

/** One provider's app: the client id (not secret) and its secret (`LEVYRAIL_OAUTH_<P>_…`, §2.7). */
export interface OAuthClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** What sign-in with a provider needs on top of the sign-in routes (ADR-011 §2.7). */
export interface OAuthLoginDeps {
  /** The providers that are on: a provider without both of its variables is absent. */
  readonly providers: Readonly<Partial<Record<LoginProvider, OAuthClient>>>;
  /** Calls to the providers; default: `fetch` with a time limit and no redirect followed. */
  readonly fetch?: FetchLike;
  /** The clock of ID-token checks; default: the system clock. */
  readonly now?: () => Date;
  /**
   * One deadline for the whole exchange with a provider (the token call, the key set, the identity
   * calls), ms. Default 8 000, below the request's own limit, so a provider that hangs ends in the
   * `303` the route promises, with `provider_unavailable` (F16-55), not in the request's 503.
   */
  readonly exchangeDeadlineMs?: number;
}

export const OAUTH_COOKIE = "__Host-levyrail_oauth";
/** A flow lives 10 minutes (ADR-011 §2.1). */
export const FLOW_TTL_SECONDS = 600;
/** The one-time sign-in token and its browser binding live 60 seconds (ADR-011 §2.2 step 4). */
export const TOKEN_TTL_SECONDS = 60;
const PROVIDER_TIMEOUT_MS = 10_000;
export const EXCHANGE_DEADLINE_MS = 8_000;
const MAX_BODY = 4 * 1024;
const HOUR = 3600;

/** The callback URL: fixed by configuration, never built from `Host` or `X-Forwarded-*` (§2.1). */
export const oauthCallbackUrl = (appOrigin: string, provider: LoginProvider): string =>
  `${appOrigin}/v1/auth/oauth/${provider}/callback`;

/** The providers that are on, in the order of the closed list. */
export const providersOn = (oauth: OAuthLoginDeps | undefined): LoginProvider[] =>
  oauth === undefined ? [] : LOGIN_PROVIDERS.filter((p) => oauth.providers[p] !== undefined);

const TURNSTILE_FAILED = JSON.stringify({
  type: `${PROBLEM_BASE}turnstile_failed`,
  title: "The human check failed",
  status: 400,
  code: "turnstile_failed",
  retryable: false,
});

const problemJson = (
  code: "validation_failed" | "service_unavailable" | "not_found" | "csrf_failed",
  detail?: string,
) => {
  const p = problem(code, detail === undefined ? {} : { detail });
  return new Response(JSON.stringify(p), {
    status: p.status,
    headers: { "Content-Type": PROBLEM_CONTENT_TYPE, "Cache-Control": "no-store" },
  });
};

const nodeSocketAddress = (c: Context): string | undefined =>
  (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
    ?.remoteAddress;

/**
 * `GET /v1/auth/providers` (no credential): the providers a person can sign in with here, so the
 * web shows only buttons that work. Empty when sign-in is not wired or switched off.
 */
export function registerAuthProviders(app: Hono, providers: readonly LoginProvider[]): void {
  const body = AuthProvidersResponse.parse({ providers: [...providers] });
  app.get("/v1/auth/providers", () =>
    Response.json(body, { headers: { "Cache-Control": "no-store" } }),
  );
}

/**
 * Whether a browser sent this request from a page of another site. `Sec-Fetch-Site` is set by the
 * browser and no page can change it: anything but `same-origin` is refused. Without it (a browser
 * from before 2019), `Origin` must be this app's own; the page's `no-referrer` policy makes a
 * same-origin form carry `Origin: null` in some browsers, which the first rule lets through and
 * the second refuses (such an old browser shows the problem answer instead of the sign-in).
 * Neither header is let through: it is what a script or an HTTP client sends, and it can only
 * spend its own address's budget. **Residual risk, recorded:** a browser that sends neither on a
 * cross-site form (Firefox before 70, IE11) is not stopped; the limit it can spend is one hour of
 * one address's sign-in, and those browsers are out of support.
 */
export function crossSite(
  secFetchSite: string | undefined,
  origin: string | undefined,
  appOrigin: string,
): boolean {
  if (secFetchSite !== undefined) return secFetchSite !== "same-origin";
  if (origin === undefined) return false;
  try {
    return origin !== new URL(appOrigin).origin;
  } catch {
    return true;
  }
}

/**
 * `POST /v1/auth/oauth/{provider}/start`: a form from the sign-in page with the human check's
 * token. The order is the magic-link request's (ADR-005 §7.8): the per-IP limit (the same bucket),
 * then the human check, then the flow; a provider that is off is `404` before anything is counted.
 */
export function registerOAuthLoginStart(
  app: Hono,
  auth: AuthDeps,
  oauth: OAuthLoginDeps,
  sessionSecret: string,
): void {
  if (Buffer.byteLength(auth.ipHashKey, "utf8") < 32)
    throw new RangeError("LEVYRAIL_IP_HASH_KEY must be at least 32 bytes");
  if (sessionSecret.length < 32) throw new RangeError("the session secret is too short");
  const hops = auth.trustedProxyHops ?? 0;
  // The magic-link request's bucket: signing in with a provider costs an abuser the same.
  const countRequest = createCounter(auth.limitDb, {
    windowSeconds: HOUR,
    max: positiveInt("magicLinkIpPerHour", auth.magicLinkIpPerHour ?? 10),
    budgetMs: positiveInt("hitTimeoutMs", auth.hitTimeoutMs ?? 2_000),
    clock: () => new Date(),
  });
  const socketAddress = auth.socketAddress ?? nodeSocketAddress;

  app.post("/v1/auth/oauth/:provider/start", async (c) => {
    const provider = c.req.param("provider");
    const client = isLoginProvider(provider) ? oauth.providers[provider] : undefined;
    if (!isLoginProvider(provider) || client === undefined) return problemJson("not_found");
    if (c.req.header("Authorization") !== undefined)
      return problemJson("validation_failed", "this route takes no credential");
    // A form is sent cross-site with no preflight: before anything is counted, a page of another
    // site must not spend the visitor's per-IP budget (finding C4-F3).
    if (crossSite(c.req.header("Sec-Fetch-Site"), c.req.header("Origin"), auth.appOrigin))
      return problemJson("csrf_failed", "a form from another site");
    if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(c.req.header("Content-Type") ?? ""))
      return problemJson("validation_failed", "expected a form");
    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return problemJson("validation_failed", "body too large");
    const form = new URLSearchParams(text);
    const keys = [...form.keys()];
    const humanToken = form.get("turnstile_token");
    // The token and nothing else: no field says where to land (no open redirect, §2.6).
    if (humanToken === null || keys.length !== 1)
      return problemJson("validation_failed", "expected turnstile_token only");

    const ip = requestClientIp(c, {
      source: auth.clientAddress,
      hops,
      socketAddress: socketAddress(c),
      logger: auth.logger,
    });
    if (ip === null) {
      auth.logger?.error("oauth start: client address unavailable");
      return problemJson("service_unavailable", "try again later");
    }
    const hit = await countRequest(`magic_ip:${keyedHash(auth.ipHashKey, "ip", ipSubject(ip))}`);
    if (hit === "error" || hit === "late") {
      auth.logger?.error("oauth start: rate-limit counter unavailable");
      return problemJson("service_unavailable", "try again later");
    }
    if (!hit.allowed) return tooMany(hit, new Date(), HOUR);
    if (!(await auth.humanCheck.verify(humanToken, ip, "oauth_start")))
      return new Response(TURNSTILE_FAILED, {
        status: 400,
        headers: { "Content-Type": PROBLEM_CONTENT_TYPE, "Cache-Control": "no-store" },
      });

    const { state, stateHash } = newState();
    try {
      await oauthBeginLogin(auth.authDb, {
        provider,
        stateHash,
        ipHmac: ipSubjectHash(auth.ipHashKey, ip),
        ttlSeconds: FLOW_TTL_SECONDS,
      });
    } catch {
      // Never the error itself.
      auth.logger?.error("oauth start: database error");
      return problemJson("service_unavailable", "try again later");
    }
    const location = authorizeUrl(provider, {
      clientId: client.clientId,
      redirectUri: oauthCallbackUrl(auth.appOrigin, provider),
      state,
      codeChallenge: pkceChallenge(pkceVerifier(sessionSecret, state)),
      ...(PROVIDERS[provider].oidc === null ? {} : { nonce: flowNonce(sessionSecret, state) }),
    });
    return new Response(null, {
      status: 303,
      headers: {
        Location: location,
        "Cache-Control": "no-store",
        // Lax: the provider's redirect back is a top-level GET from another site (§2.1).
        "Set-Cookie": `${OAUTH_COOKIE}=${state}; Path=/; Max-Age=${String(FLOW_TTL_SECONDS)}; HttpOnly; Secure; SameSite=Lax`,
      },
    });
  });
}

/** The closed list of a failed sign-in (ADR-011 §2.1): never the provider's own text. */
export type OAuthSignInError =
  "oauth_denied" | "oauth_failed" | "email_not_verified" | "provider_unavailable";

export const OAUTH_COOKIE_CLEAR = `${OAUTH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

/** The cookie `__Host-levyrail_oauth` of a request, only when it has the form of a token. */
export function oauthCookie(header: string | undefined): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === OAUTH_COOKIE) {
      const v = part.slice(at + 1).trim();
      return /^[A-Za-z0-9_-]{43}$/.test(v) ? v : undefined;
    }
  }
  return undefined;
}

/** `fetch` bounded in time (each call, and the exchange's deadline), following no redirect (what `providerJson` expects of its caller). */
const boundedFetch = async (
  url: string,
  init: Parameters<FetchLike>[1],
  deadline: AbortSignal,
): ReturnType<FetchLike> => {
  const res = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.any([deadline, AbortSignal.timeout(PROVIDER_TIMEOUT_MS)]),
  });
  return { status: res.status, text: () => textUpTo(res, MAX_PROVIDER_ANSWER) };
};

/**
 * `GET /v1/auth/oauth/{provider}/callback`: always `303`, to the web's callback page with the
 * one-time token in the fragment, or to the sign-in page with one code of the closed list. The
 * order: the browser binding (before any database read), the provider's answer, whether the flow is
 * live (a read, F14-4), the provider's identity (an address only when it is verified), then the one database step.
 */
export function registerOAuthLoginCallback(
  app: Hono,
  auth: AuthDeps,
  oauth: OAuthLoginDeps,
  sessionSecret: string,
): void {
  const hops = auth.trustedProxyHops ?? 0;
  const socketAddress = auth.socketAddress ?? nodeSocketAddress;
  const clock = oauth.now ?? (() => new Date());
  const to = (location: string, cookie: string) =>
    new Response(null, {
      status: 303,
      headers: { Location: location, "Cache-Control": "no-store", "Set-Cookie": cookie },
    });
  const failed = (code: OAuthSignInError) =>
    to(`${auth.appOrigin}/sign-in?error=${code}`, OAUTH_COOKIE_CLEAR);

  app.get("/v1/auth/oauth/:provider/callback", async (c) => {
    const provider = c.req.param("provider");
    const client = isLoginProvider(provider) ? oauth.providers[provider] : undefined;
    if (!isLoginProvider(provider) || client === undefined) return failed("oauth_failed");
    const query = OAuthCallbackQuery.safeParse(c.req.query());
    if (!query.success) return failed("oauth_failed");
    const { code, state, error } = query.data;
    // 1. This browser started this flow: the cookie is the state (constant time), before any
    // database read or call to the provider. Every answer below clears it.
    const cookie = oauthCookie(c.req.header("Cookie"));
    if (state === undefined || !sameToken(cookie, state)) return failed("oauth_failed");
    // The person said no at the provider; the provider's own text is not shown or logged.
    if (error !== undefined)
      return failed(error === "access_denied" ? "oauth_denied" : "oauth_failed");
    if (code === undefined) return failed("oauth_failed");
    const ip = requestClientIp(c, {
      source: auth.clientAddress,
      hops,
      socketAddress: socketAddress(c),
      logger: auth.logger,
    });
    if (ip === null) {
      auth.logger?.error("oauth callback: client address unavailable");
      return failed("provider_unavailable");
    }

    // 1b. A flow that is no longer live gets no call to the provider (F14-4, ADR-011 §2.2). This is
    // a read and an early stop only: the consuming step in 4 still decides, so a flow that ends
    // between the two is refused there as before. An unknown, used, expired or other provider's
    // flow answers like any other refusal, so nothing is learned from the difference.
    let live: boolean;
    try {
      live = await oauthLoginFlowLive(auth.authDb, sha256Hex(state), provider);
    } catch {
      auth.logger?.error("oauth callback: database error");
      return failed("oauth_failed");
    }
    if (!live) return failed("oauth_failed");

    // 2. Who it is, from the provider. Its tokens live only in this block. One deadline for the
    // whole block: the default fetch stops with it, and the block is left at once whatever the
    // fetch does, so a provider that hangs sends the person back to the sign-in page (F16-55).
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort();
    }, oauth.exchangeDeadlineMs ?? EXCHANGE_DEADLINE_MS);
    const callProvider: FetchLike =
      oauth.fetch ?? ((url, init) => boundedFetch(url, init, deadline.signal));
    const expired = new Promise<never>((_resolve, reject) => {
      deadline.signal.addEventListener("abort", () => {
        reject(new OAuthError("provider_unavailable"));
      });
    });
    expired.catch(() => undefined); // read only through the race below
    let identity: { subject: string; email: string | null };
    try {
      identity = await Promise.race([
        (async () => {
          const tokens = await exchangeCode(
            provider,
            {
              clientId: client.clientId,
              clientSecret: client.clientSecret,
              code,
              redirectUri: oauthCallbackUrl(auth.appOrigin, provider),
              codeVerifier: pkceVerifier(sessionSecret, state),
            },
            callProvider,
          );
          return readIdentity(provider, tokens, {
            fetch: callProvider,
            now: clock(),
            clientId: client.clientId,
            nonce: flowNonce(sessionSecret, state),
          });
        })(),
        expired,
      ]);
    } catch (e) {
      if (e instanceof OAuthError) return failed(e.code);
      auth.logger?.error("oauth callback: provider error");
      return failed("provider_unavailable");
    } finally {
      clearTimeout(timer);
    }

    // 3. No verified address, no sign-in (§2.3): never an account from an unverified one.
    const email = identity.email === null ? null : normalizeEmail(identity.email);
    if (email === null) return failed("email_not_verified");

    // 4. The one-time token of the magic-link kind, bound to this browser by a fresh cookie.
    const token = newToken();
    const hash = tokenHash(token);
    if (hash === null) throw new Error("token generation failed");
    const binding = randomToken();
    let outcome: Awaited<ReturnType<typeof oauthCompleteLogin>>;
    try {
      outcome = await oauthCompleteLogin(auth.authDb, {
        stateHash: sha256Hex(state),
        provider,
        subject: identity.subject,
        email,
        tokenHash: hash,
        bindingHash: sha256Hex(binding),
        ipHmac: ipSubjectHash(auth.ipHashKey, ip),
        tokenTtlSeconds: TOKEN_TTL_SECONDS,
      });
    } catch {
      // Never the error itself: its detail can hold the address.
      auth.logger?.error("oauth callback: database error");
      return failed("oauth_failed");
    }
    // An unknown, used or expired flow, or a second subject of this provider for that person.
    if (outcome !== "minted") return failed("oauth_failed");
    return to(
      `${auth.appOrigin}/auth/callback#token=${token}`,
      `${OAUTH_COOKIE}=${binding}; Path=/; Max-Age=${String(TOKEN_TTL_SECONDS)}; HttpOnly; Secure; SameSite=Lax`,
    );
  });
}

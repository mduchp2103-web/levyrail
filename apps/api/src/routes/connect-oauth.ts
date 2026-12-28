// The read-only connect buttons (ADR-011 §2.5, §2.6; api-spec §6.6b; F1b §5):
// `POST /v1/connectors/oauth/{provider}/start` and `GET /v1/connectors/oauth/{provider}/callback`.
// The tenant is the session's, written into the flow at `start`; nothing the provider answers
// changes it (hard rule 2). The callback has no session cookie: the flow is found by its state and
// the browser binding cookie, and the store's `complete` checks the flow's session, role and lock.
// A grant that can write is refused; a token lives only in the callback and in the sealed row.
import { ConnectorOAuthStartRequest, OAuthCallbackQuery } from "@levyrail/contracts/api";
import {
  type KeyCheckGet,
  type ShopifyReadScope,
  checkPastedKeyGrants,
} from "@levyrail/connectors-verified";
import { type ConnectorKey, type SealedSecret, sealConnectorSecret, uuidv7 } from "@levyrail/db";
import {
  type FetchLike,
  OAuthError,
  isShopifyShop,
  newState,
  sameToken,
  sha256Hex,
  verifyShopifyHmac,
} from "@levyrail/oauth-core";
import type { Context, Hono } from "hono";
import type { Env } from "../auth.js";
import { requireRole } from "../auth/member-role.js";
import { OAUTH_COOKIE, OAUTH_COOKIE_CLEAR, oauthCookie } from "../auth/oauth-login.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, notFound, readBounded } from "./actions.js";
import {
  type ConnectClient,
  ConnectExchangeRefused,
  type ConnectFailReason,
  type ConnectProvider,
  connectAuthorizeUrl,
  exchangeConnectCode,
  isConnectProvider,
} from "./connect-providers.js";
import { DEADLINE, EXCHANGE_DEADLINE_MS, withinDeadline } from "./provider-deadline.js";
import { type ActiveSession, signedInGate } from "./signed-in.js";

/** A connect flow as the database gives it back before it is completed (issue #953 item 2). */
export interface ConnectFlow {
  readonly orgId: string;
  /** The Shopify shop of the flow; null for the others. */
  readonly host: string | null;
}

/** The outcome of the one call that consumes the flow and stores the account. */
export type ConnectOutcome = "connected" | "flow_invalid" | "connector_exists" | "not_allowed";

/**
 * C1's `oauthBeginConnect`, `oauthFindConnect` and `oauthCompleteConnect` (issue #953 item 2, with
 * their meaning) and the live-account read, behind one port: the adapter is PR3, tests use a fake.
 */
export interface ConnectFlowStore {
  hasLiveAccount(orgId: string, provider: ConnectProvider): Promise<boolean>;
  begin(
    orgId: string,
    flow: {
      readonly userId: string;
      readonly sessionId: string;
      readonly provider: ConnectProvider;
      readonly stateHash: string;
      readonly host: string | null;
      readonly ttlSeconds: number;
    },
  ): Promise<"begun" | "not_allowed">;
  find(stateHash: string, provider: ConnectProvider): Promise<ConnectFlow | null>;
  complete(input: {
    readonly stateHash: string;
    readonly provider: ConnectProvider;
    readonly accountId: string;
    readonly orgId: string;
    readonly label: string;
    readonly host: string | null;
    readonly sealed: SealedSecret;
    /** Shopify: the read handles the independent check saw granted; null for the others. */
    readonly readScopes: readonly ShopifyReadScope[] | null;
  }): Promise<ConnectOutcome>;
}

/** What the connect buttons need (ADR-011 §2.7). A provider without both variables is off. */
export interface ConnectOAuthDeps {
  readonly providers: Readonly<Partial<Record<ConnectProvider, ConnectClient>>>;
  readonly flows: ConnectFlowStore;
  /** Calls to the providers: bounded in time, no redirect followed. */
  readonly fetch: FetchLike;
  /** The web's origin: the callback URL and the connectors page (configuration, never `Host`). */
  readonly appOrigin: string;
  /**
   * The session gate of `start`: session cookie and CSRF header. The app passes `{ deps }` and the
   * route calls `signedInGate(deps)` inline, where the CSRF drift scan sees it; tests pass a gate.
   */
  readonly signedIn:
    ((c: Context<Env>) => Promise<ActiveSession | Response>) | { readonly deps: ApiDeps };
  /** The same sealing key and bounded reader as a pasted key (F1 §5b); null key: off (503). */
  readonly key: ConnectorKey | null;
  readonly get: KeyCheckGet;
  readonly logger?: ApiDeps["logger"];
  /** One deadline for the exchange and the key check together, ms (default 8 000, below the request's limit). */
  readonly exchangeDeadlineMs?: number;
}

/** A flow lives 10 minutes (ADR-011 §2.1). */
export const CONNECT_FLOW_TTL_SECONDS = 600;
const MAX_BODY = 1024;

/** The closed list after `/connections?error=` (ADR-011 §2.1, amended by F1b §5). */
export type ConnectError =
  | "oauth_denied"
  | "oauth_failed"
  | "provider_unavailable"
  | "scope_refused"
  | "connector_exists"
  | "credential_refused";

/** The callback URL: fixed by configuration, never built from `Host` or `X-Forwarded-*`. */
export const connectCallbackUrl = (appOrigin: string, provider: ConnectProvider): string =>
  `${appOrigin}/v1/connectors/oauth/${provider}/callback`;

const LABEL: Record<ConnectProvider, string> = { notion: "Notion", shopify: "Shopify" };

export function registerConnectOAuthRoutes(app: Hono<Env>, connect: ConnectOAuthDeps): void {
  const { appOrigin, key, flows } = connect;

  app.post("/v1/connectors/oauth/:provider/start", async (c) => {
    const provider = c.req.param("provider");
    const client = isConnectProvider(provider) ? connect.providers[provider] : undefined;
    if (!isConnectProvider(provider) || client === undefined) return notFound();
    const gate = connect.signedIn;
    const state = typeof gate === "function" ? await gate(c) : await signedInGate(gate.deps)(c);
    if (state instanceof Response) return state;
    // ADR-017 §2.2: connecting an account needs `admin`, read before the body, a flow or a provider.
    const refused = requireRole(c, state.session.role, "admin");
    if (refused !== null) return refused;
    // The tenant is the session's only (hard rule 2).
    const { orgId, userId } = state.session;

    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return problemResponse(c, "validation_failed", { detail: "body too large" });
    let json: unknown;
    try {
      json = text.trim() === "" ? {} : JSON.parse(text);
    } catch {
      return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
    }
    const input = checkBody(ConnectorOAuthStartRequest, json);
    if (input instanceof Response) return input;
    // `shop` is Shopify's, and Shopify's only (ADR-011 §2.5).
    const host = input.shop ?? null;
    if ((provider === "shopify") !== (host !== null))
      return problemResponse(c, "validation_failed", {
        detail: provider === "shopify" ? "shop is required" : "shop is for Shopify only",
      });
    if (host !== null && !isShopifyShop(host))
      return problemResponse(c, "validation_failed", { detail: "shop" });
    if (key === null)
      return problemResponse(c, "service_unavailable", {
        detail: "connecting an account is not configured",
      });
    if (await flows.hasLiveAccount(orgId, provider)) return problemResponse(c, "connector_exists");

    const { state: flowState, stateHash } = newState();
    const begun = await flows.begin(orgId, {
      userId,
      sessionId: state.sessionId,
      provider,
      stateHash,
      host,
      ttlSeconds: CONNECT_FLOW_TTL_SECONDS,
    });
    // The session ended or the org was locked after the gate: no flow, no consent page. No answer
    // is documented for this race (api-spec §6.6b); the gate's own for a locked org is the closest.
    if (begun === "not_allowed") return problemResponse(c, "account_locked");
    const authorize_url = connectAuthorizeUrl(provider, {
      clientId: client.clientId,
      redirectUri: connectCallbackUrl(appOrigin, provider),
      state: flowState,
      host,
    });
    return c.json({ authorize_url }, 200, {
      "Cache-Control": "no-store",
      // Lax: the provider's redirect back is a top-level GET from another site (ADR-011 §2.1).
      "Set-Cookie": `${OAUTH_COOKIE}=${flowState}; Path=/; Max-Age=${String(CONNECT_FLOW_TTL_SECONDS)}; HttpOnly; Secure; SameSite=Lax`,
    });
  });

  // Every answer goes back to the configured origin's connectors page, never to a request value.
  const to = (query: string) =>
    new Response(null, {
      status: 303,
      headers: {
        Location: `${appOrigin}/connections?${query}`,
        "Cache-Control": "no-store",
        "Set-Cookie": OAUTH_COOKIE_CLEAR,
      },
    });
  const failed = (code: ConnectError) => to(`error=${code}`);
  // The page shows `oauth_failed` for about a dozen causes; the log names the cause as a closed
  // reason, with the provider's name and nothing the provider, the browser or the flow sent.
  const failedBecause = (code: ConnectError, provider: string, reason: ConnectFailReason) => {
    connect.logger?.error(`connect callback failed: provider=${provider} reason=${reason}`);
    return failed(code);
  };
  const dbError = () => {
    connect.logger?.error("connect callback: database error");
    return failed("oauth_failed");
  };

  app.get("/v1/connectors/oauth/:provider/callback", async (c) => {
    const provider = c.req.param("provider");
    const client = isConnectProvider(provider) ? connect.providers[provider] : undefined;
    if (!isConnectProvider(provider) || client === undefined)
      return failedBecause("oauth_failed", "unknown", "not_configured");
    const query = OAuthCallbackQuery.safeParse(c.req.query());
    if (!query.success) return failedBecause("oauth_failed", provider, "bad_query");
    const { code, state, error } = query.data;
    // 1. This browser started this flow, before any database read or call to the provider.
    const cookie = oauthCookie(c.req.header("Cookie"));
    if (state === undefined || !sameToken(cookie, state))
      return failedBecause("oauth_failed", provider, "state_mismatch");
    if (error !== undefined)
      return error === "access_denied"
        ? failed("oauth_denied")
        : failedBecause("oauth_failed", provider, "provider_error");
    if (code === undefined) return failedBecause("oauth_failed", provider, "no_code");
    const params = new URL(c.req.url).searchParams;
    if (provider === "shopify" && !verifyShopifyHmac(params, client.clientSecret))
      return failedBecause("oauth_failed", provider, "bad_hmac");
    if (key === null) return failedBecause("provider_unavailable", provider, "key_unavailable");

    // 2. The flow: its org and, for Shopify, its shop, which the callback's must equal.
    const stateHash = sha256Hex(state);
    let flow: ConnectFlow | null;
    try {
      flow = await flows.find(stateHash, provider);
    } catch {
      return dbError();
    }
    if (flow === null) return failedBecause("oauth_failed", provider, "flow_not_found");
    if (provider === "shopify" && params.get("shop") !== flow.host)
      return failedBecause("oauth_failed", provider, "shop_mismatch");

    // 3. The grant, then the same read-only check as a pasted key (F1 §5b step 2). One deadline
    // for both (F16-55): past it the person is sent back with provider_unavailable.
    // The work returns what happened; the log line is written here, once, after the race, so a
    // late result never logs a second reason and a late token never starts the key check.
    type Phase = "exchange" | "key_check";
    const progress: { phase: Phase; expired: boolean } = { phase: "exchange", expired: false };
    const exchanged = await withinDeadline(
      connect.exchangeDeadlineMs ?? EXCHANGE_DEADLINE_MS,
      async (): Promise<
        | { readonly refused: ConnectError; readonly reason: ConnectFailReason }
        | {
            readonly token: string;
            readonly checked: Awaited<ReturnType<typeof checkPastedKeyGrants>>;
          }
      > => {
        let token: string;
        try {
          token = await exchangeConnectCode(
            provider,
            { client, code, redirectUri: connectCallbackUrl(appOrigin, provider), host: flow.host },
            connect.fetch,
          );
        } catch (e) {
          if (e instanceof OAuthError && e.code === "provider_unavailable")
            return { refused: "provider_unavailable", reason: "exchange_unavailable" };
          return {
            refused: "oauth_failed",
            reason: e instanceof ConnectExchangeRefused ? e.reason : "exchange_refused",
          };
        }
        if (progress.expired)
          return { refused: "provider_unavailable", reason: "exchange_unavailable" };
        progress.phase = "key_check";
        const checked = await checkPastedKeyGrants(
          { provider, host: flow.host, secret: token },
          connect.get,
        );
        return { token, checked };
      },
    );
    if (exchanged === DEADLINE) {
      progress.expired = true;
      return failedBecause(
        "provider_unavailable",
        provider,
        progress.phase === "exchange" ? "exchange_unavailable" : "key_check_unavailable",
      );
    }
    if ("refused" in exchanged) return failedBecause(exchanged.refused, provider, exchanged.reason);
    const { token, checked } = exchanged;
    if (checked.result === "can_write")
      return failedBecause("scope_refused", provider, "scope_refused");
    if (checked.result === "refused")
      return failedBecause("credential_refused", provider, "credential_refused");
    if (checked.result === "unavailable")
      return failedBecause("provider_unavailable", provider, "key_check_unavailable");

    // 4. Sealed for the flow's org, stored in the one call that checks the session and the role.
    const accountId = uuidv7();
    const sealed = sealConnectorSecret(
      key,
      { orgId: flow.orgId, accountId, provider, host: flow.host },
      token,
    );
    let outcome: ConnectOutcome;
    try {
      outcome = await flows.complete({
        stateHash,
        provider,
        accountId,
        orgId: flow.orgId,
        label: flow.host ?? LABEL[provider],
        host: flow.host,
        sealed,
        readScopes: provider === "shopify" ? checked.readScopes : null,
      });
    } catch {
      return dbError();
    }
    if (outcome === "connector_exists")
      return failedBecause("connector_exists", provider, "connector_exists");
    if (outcome !== "connected") return failedBecause("oauth_failed", provider, outcome);
    return to(`connected=${provider}`);
  });
}

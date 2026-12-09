// The read-only connect buttons (ADR-011 §2.5, §2.6; api-spec §6.6b; F1b §5):
// `POST /v1/connectors/oauth/{provider}/start` and `GET /v1/connectors/oauth/{provider}/callback`.
// The tenant is the session's, taken at `start` and written into the flow; nothing the provider
// answers chooses or changes it (hard rule 2). The callback carries no session cookie (it is
// `SameSite=Strict`): the flow is found by its state and the browser binding cookie, and the
// database checks, in the one call that stores the account, that the flow's session is still live,
// its user may still connect and the org is not locked. A grant that can write is refused and its
// token is never stored; a token lives only in this file's callback and in the sealed row.
import { ConnectorOAuthStartRequest, OAuthCallbackQuery } from "@levyrail/contracts/api";
import { checkPastedKey } from "@levyrail/connectors-verified";
import {
  type ConnectorKey,
  type SealedSecret,
  connectorAccountFor,
  connectorKeyFromEnv,
  sealConnectorSecret,
  uuidv7,
  withOrg,
} from "@levyrail/db";
import {
  type FetchLike,
  OAuthError,
  isShopifyShop,
  newState,
  sameToken,
  sha256Hex,
  verifyShopifyHmac,
} from "@levyrail/oauth-core";
import type { Hono } from "hono";
import type { Env } from "../auth.js";
import { OAUTH_COOKIE, OAUTH_COOKIE_CLEAR, oauthCookie } from "../auth/oauth-login.js";
import type { ApiDeps } from "../deps.js";
import { problemResponse } from "../problems.js";
import { checkBody, notFound, readBounded } from "./actions.js";
import { type ConnectorRouteDeps, boundedKeyCheckGet } from "./connectors.js";
import {
  type ConnectClient,
  type ConnectProvider,
  connectAuthorizeUrl,
  exchangeConnectCode,
  isConnectProvider,
} from "./connect-providers.js";
import { signedInGate } from "./signed-in.js";

/** A connect flow as the database gives it back before it is completed (issue #953 item 2). */
export interface ConnectFlow {
  readonly orgId: string;
  /** The Shopify shop of the flow; null for the others. */
  readonly host: string | null;
}

/** The outcome of the one call that consumes the flow and stores the account. */
export type ConnectOutcome = "connected" | "flow_invalid" | "connector_exists" | "not_allowed";

/**
 * C1's flow functions (issue #953 item 2), injected so this route is built and tested on fakes
 * until they exist. `begin` runs as the session's user and stores nothing when that session is no
 * longer live for its user and org or the org is locked (`not_allowed`); `find` reads a live, unconsumed flow by its
 * state hash and provider without consuming it (the org is needed to seal the token); `complete`
 * consumes it and stores the account in one statement, checking the flow's session, its user's
 * role and the org's lock, and that the account's org and host are the flow's.
 */
export interface ConnectFlowStore {
  begin(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly sessionId: string;
    readonly provider: ConnectProvider;
    readonly stateHash: string;
    readonly host: string | null;
    readonly ttlSeconds: number;
  }): Promise<"begun" | "not_allowed">;
  find(stateHash: string, provider: ConnectProvider): Promise<ConnectFlow | null>;
  complete(input: {
    readonly stateHash: string;
    readonly provider: ConnectProvider;
    readonly accountId: string;
    readonly orgId: string;
    readonly label: string;
    readonly host: string | null;
    readonly sealed: SealedSecret;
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
}

/** A flow lives 10 minutes (ADR-011 §2.1). */
export const CONNECT_FLOW_TTL_SECONDS = 600;
const MAX_BODY = 1024;

/** The closed list after `/connectors?error=` (ADR-011 §2.1, amended by F1b §5). */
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

export function registerConnectOAuthRoutes(
  app: Hono<Env>,
  deps: ApiDeps,
  connect: ConnectOAuthDeps,
): void {
  const signedIn = signedInGate(deps);
  const { appOrigin } = connect;
  // The same sealing key and the same bounded reader as a pasted key (F1 §5b).
  const connectors: Pick<ConnectorRouteDeps, "key" | "get"> = deps.connectors ?? {
    key: connectorKeyFromEnv(),
    get: boundedKeyCheckGet({ devPrivateHosts: new Set() }),
  };
  const key: ConnectorKey | null = connectors.key;

  app.post("/v1/connectors/oauth/:provider/start", async (c) => {
    const provider = c.req.param("provider");
    const client = isConnectProvider(provider) ? connect.providers[provider] : undefined;
    if (!isConnectProvider(provider) || client === undefined) return notFound();
    const state = await signedIn(c);
    if (state instanceof Response) return state;
    const { orgId, userId } = state.session;
    const { sessionId } = state;

    const text = await readBounded(c.req.raw, MAX_BODY);
    if (text === null) return problemResponse(c, "validation_failed", { detail: "body too large" });
    let json: unknown = {};
    if (text.trim() !== "") {
      try {
        json = JSON.parse(text);
      } catch {
        return problemResponse(c, "validation_failed", { detail: "body is not JSON" });
      }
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
    const live = await withOrg(deps.db, orgId, (tx) => connectorAccountFor(tx, orgId, provider));
    if (live !== null) return problemResponse(c, "connector_exists");

    const { state: flowState, stateHash } = newState();
    const begun = await connect.flows.begin({
      orgId,
      userId,
      sessionId,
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

  const to = (location: string) =>
    new Response(null, {
      status: 303,
      headers: {
        Location: location,
        "Cache-Control": "no-store",
        "Set-Cookie": OAUTH_COOKIE_CLEAR,
      },
    });
  const failed = (code: ConnectError) => to(`${appOrigin}/connectors?error=${code}`);

  app.get("/v1/connectors/oauth/:provider/callback", async (c) => {
    const provider = c.req.param("provider");
    const client = isConnectProvider(provider) ? connect.providers[provider] : undefined;
    if (!isConnectProvider(provider) || client === undefined) return failed("oauth_failed");
    const query = OAuthCallbackQuery.safeParse(c.req.query());
    if (!query.success) return failed("oauth_failed");
    const { code, state, error } = query.data;
    // 1. This browser started this flow, before any database read or call to the provider.
    const cookie = oauthCookie(c.req.header("Cookie"));
    if (state === undefined || !sameToken(cookie, state)) return failed("oauth_failed");
    if (error !== undefined)
      return failed(error === "access_denied" ? "oauth_denied" : "oauth_failed");
    if (code === undefined) return failed("oauth_failed");
    const params = new URL(c.req.url).searchParams;
    if (provider === "shopify" && !verifyShopifyHmac(params, client.clientSecret))
      return failed("oauth_failed");
    if (key === null) return failed("provider_unavailable");

    // 2. The flow: its org and, for Shopify, its shop, which the callback's must equal.
    const stateHash = sha256Hex(state);
    let flow: ConnectFlow | null;
    try {
      flow = await connect.flows.find(stateHash, provider);
    } catch {
      deps.logger?.error("connect callback: database error");
      return failed("oauth_failed");
    }
    if (flow === null) return failed("oauth_failed");
    if (provider === "shopify" && params.get("shop") !== flow.host) return failed("oauth_failed");

    // 3. The grant, then the same read-only check as a pasted key (F1 §5b step 2).
    let token: string;
    try {
      token = await exchangeConnectCode(
        provider,
        {
          client,
          code,
          redirectUri: connectCallbackUrl(appOrigin, provider),
          host: flow.host,
        },
        connect.fetch,
      );
    } catch (e) {
      if (e instanceof OAuthError && e.code === "provider_unavailable")
        return failed("provider_unavailable");
      return failed("oauth_failed");
    }
    const checked = await checkPastedKey(
      { provider, host: flow.host, secret: token },
      connectors.get,
    );
    if (checked === "can_write") return failed("scope_refused");
    if (checked === "refused") return failed("credential_refused");
    if (checked === "unavailable") return failed("provider_unavailable");

    // 4. Sealed for the flow's org, stored in the one call that checks the session and the role.
    const accountId = uuidv7();
    const sealed = sealConnectorSecret(
      key,
      { orgId: flow.orgId, accountId, provider, host: flow.host },
      token,
    );
    let outcome: ConnectOutcome;
    try {
      outcome = await connect.flows.complete({
        stateHash,
        provider,
        accountId,
        orgId: flow.orgId,
        label: flow.host ?? LABEL[provider],
        host: flow.host,
        sealed,
      });
    } catch {
      deps.logger?.error("connect callback: database error");
      return failed("oauth_failed");
    }
    if (outcome === "connector_exists") return failed("connector_exists");
    if (outcome !== "connected") return failed("oauth_failed");
    return to(`${appOrigin}/connectors?connected=${provider}`);
  });
}

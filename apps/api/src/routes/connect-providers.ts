// The providers of the read-only connect buttons (ADR-011 §2.5; F1b §5): how the consent page is
// addressed and how a code becomes an access token. Pure but for the injected `fetch`. Endpoints and
// answer shapes are "to check" against each provider before the first live run (ADR-011 §7 point 4);
// the tests run them against fakes. May move into `packages/oauth-core` (C1, issue #953).
import {
  type FetchLike,
  OAuthError,
  isRecord,
  isShopifyShop,
  providerJson,
} from "@levyrail/oauth-core";

export const CONNECT_PROVIDERS = ["notion", "shopify"] as const;
export type ConnectProvider = (typeof CONNECT_PROVIDERS)[number];
export const isConnectProvider = (v: unknown): v is ConnectProvider =>
  (CONNECT_PROVIDERS as readonly unknown[]).includes(v);

/** One provider's app (`LEVYRAIL_OAUTH_<P>_CLIENT_ID` / `…_CLIENT_SECRET`, ADR-011 §2.7). */
export interface ConnectClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** Shopify's one scope (ADR-011 §2.5): orders, read only. */
export const SHOPIFY_SCOPE = "read_orders";

export interface ConnectAuthorizeInput {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  /** The Shopify shop of the flow; null for the others. */
  readonly host: string | null;
}

/** The consent page. Shopify's is on the shop's own host, the flow's validated `host`. */
export function connectAuthorizeUrl(
  provider: ConnectProvider,
  input: ConnectAuthorizeInput,
): string {
  if (provider === "notion") {
    const u = new URL("https://api.notion.com/v1/oauth/authorize");
    u.searchParams.set("client_id", input.clientId);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("owner", "user");
    u.searchParams.set("redirect_uri", input.redirectUri);
    u.searchParams.set("state", input.state);
    return u.toString();
  }
  // Checked again here, not only when the flow starts: the host goes into the URL.
  if (!isShopifyShop(input.host)) throw new Error("a Shopify flow names a valid shop");
  const u = new URL(`https://${input.host}/admin/oauth/authorize`);
  u.searchParams.set("client_id", input.clientId);
  u.searchParams.set("scope", SHOPIFY_SCOPE);
  u.searchParams.set("redirect_uri", input.redirectUri);
  u.searchParams.set("state", input.state);
  return u.toString();
}

export interface ConnectExchangeInput {
  readonly client: ConnectClient;
  readonly code: string;
  readonly redirectUri: string;
  readonly host: string | null;
}

/**
 * The provider's grant. Only an access token that does not expire is kept (ADR-011 §2.5): an answer
 * with a refresh token or an expiry is refused here (`oauth_failed`), and nothing is stored.
 */
export async function exchangeConnectCode(
  provider: ConnectProvider,
  input: ConnectExchangeInput,
  fetch: FetchLike,
): Promise<string> {
  let answer: unknown;
  if (provider === "notion") {
    const basic = Buffer.from(`${input.client.clientId}:${input.client.clientSecret}`).toString(
      "base64",
    );
    answer = await providerJson(fetch, "https://api.notion.com/v1/oauth/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri,
      }),
    });
  } else {
    if (!isShopifyShop(input.host)) throw new OAuthError("oauth_failed");
    answer = await providerJson(fetch, `https://${input.host}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_id: input.client.clientId,
        client_secret: input.client.clientSecret,
        code: input.code,
      }),
    });
  }
  if (!isRecord(answer)) throw new OAuthError("oauth_failed");
  const token = answer.access_token;
  if (typeof token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(token))
    throw new OAuthError("oauth_failed");
  // An expiring grant needs the refresh of an amendment first (ADR-011 §2.5): not stored.
  if (answer.refresh_token !== undefined || answer.expires_in !== undefined)
    throw new OAuthError("oauth_failed");
  return token;
}

/** `fetch` bounded in time (10 s), following no redirect: what `providerJson` expects. */
export const boundedConnectFetch: FetchLike = async (url, init) => {
  const res = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, text: () => res.text() };
};

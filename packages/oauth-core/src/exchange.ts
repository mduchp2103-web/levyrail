import { type FetchLike, OAuthError, isRecord, providerJson } from "./errors.js";
import { type IdTokenIdentity, verifyIdToken } from "./id-token.js";
import { GITHUB_API, type LoginProvider, PROVIDERS } from "./providers.js";

export interface ExchangeInput {
  clientId: string;
  clientSecret: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}

export interface ProviderTokens {
  accessToken: string | null;
  idToken: string | null;
}

/** Exchanges the code at the provider's token endpoint. The tokens are for `readIdentity` only. */
export async function exchangeCode(
  provider: LoginProvider,
  input: ExchangeInput,
  fetch: FetchLike,
): Promise<ProviderTokens> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    client_secret: input.clientSecret,
    code_verifier: input.codeVerifier,
  }).toString();
  const json = await providerJson(fetch, PROVIDERS[provider].tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
  });
  // GitHub answers 200 with `{ error }` for a bad code.
  if (!isRecord(json) || json.error !== undefined) throw new OAuthError("oauth_failed");
  const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
  return { accessToken: str(json.access_token), idToken: str(json.id_token) };
}

export interface IdentityDeps {
  fetch: FetchLike;
  now: Date;
  clientId: string;
  /** The flow's nonce (OpenID providers). */
  nonce: string;
}

/**
 * Who the provider says this is: the stable subject, and an address only when the provider says it
 * is verified (ADR-011 §2.2 step 2). The caller then throws the provider's tokens away.
 */
export async function readIdentity(
  provider: LoginProvider,
  tokens: ProviderTokens,
  deps: IdentityDeps,
): Promise<IdTokenIdentity> {
  const p = PROVIDERS[provider];
  if (p.oidc !== null) {
    if (tokens.idToken === null) throw new OAuthError("oauth_failed");
    const jwks = await providerJson(deps.fetch, p.oidc.jwksUri, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    return verifyIdToken(tokens.idToken, {
      issuers: p.oidc.issuers,
      audience: deps.clientId,
      nonce: deps.nonce,
      jwks,
      now: deps.now,
    });
  }
  // GitHub: no ID token. The numeric id is the subject; the login name can change hands.
  if (tokens.accessToken === null) throw new OAuthError("oauth_failed");
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${tokens.accessToken}`,
    "user-agent": "levyrail",
  };
  const user = await providerJson(deps.fetch, `${GITHUB_API}/user`, { method: "GET", headers });
  if (!isRecord(user) || !Number.isSafeInteger(user.id) || (user.id as number) <= 0)
    throw new OAuthError("oauth_failed");
  const emails = await providerJson(deps.fetch, `${GITHUB_API}/user/emails`, {
    method: "GET",
    headers,
  });
  const primary = Array.isArray(emails)
    ? emails.find(
        (e): e is Record<string, unknown> =>
          isRecord(e) && e.primary === true && e.verified === true && typeof e.email === "string",
      )
    : undefined;
  const email = primary !== undefined && primary.email !== "" ? (primary.email as string) : null;
  return { subject: String(user.id), email };
}

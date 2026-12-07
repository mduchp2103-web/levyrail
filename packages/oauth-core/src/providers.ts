/** The sign-in providers of the debut (ADR-011; founder 7/12/2026: Apple is after the debut). */
export const LOGIN_PROVIDERS = ["google", "github"] as const;
export type LoginProvider = (typeof LOGIN_PROVIDERS)[number];
export const isLoginProvider = (v: unknown): v is LoginProvider =>
  typeof v === "string" && (LOGIN_PROVIDERS as readonly string[]).includes(v);

export interface ProviderDescription {
  readonly authorizeEndpoint: string;
  readonly tokenEndpoint: string;
  /** The least that tells who it is (ADR-011 §2.2 step 3). */
  readonly scopes: readonly string[];
  /** OpenID Connect: the identity is read from a signed ID token. Null: from the provider's API. */
  readonly oidc: { readonly issuers: readonly string[]; readonly jwksUri: string } | null;
}

export const PROVIDERS: Readonly<Record<LoginProvider, ProviderDescription>> = {
  google: {
    authorizeEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    scopes: ["openid", "email"],
    oidc: {
      issuers: ["https://accounts.google.com", "accounts.google.com"],
      jwksUri: "https://www.googleapis.com/oauth2/v3/certs",
    },
  },
  github: {
    authorizeEndpoint: "https://github.com/login/oauth/authorize",
    tokenEndpoint: "https://github.com/login/oauth/access_token",
    scopes: ["read:user", "user:email"],
    oidc: null,
  },
};

export const GITHUB_API = "https://api.github.com";

export interface AuthorizeInput {
  clientId: string;
  /** Fixed by configuration (ADR-011 §2.1); never built from the request. */
  redirectUri: string;
  state: string;
  codeChallenge: string;
  /** OpenID providers only. */
  nonce?: string;
}

/** The URL the browser is sent to. Every flow carries `state` and PKCE (S256). */
export function authorizeUrl(provider: LoginProvider, input: AuthorizeInput): string {
  const p = PROVIDERS[provider];
  const u = new URL(p.authorizeEndpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", input.clientId);
  u.searchParams.set("redirect_uri", input.redirectUri);
  u.searchParams.set("scope", p.scopes.join(" "));
  u.searchParams.set("state", input.state);
  u.searchParams.set("code_challenge", input.codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  if (p.oidc !== null) {
    if (input.nonce === undefined) throw new Error("oauth: an OpenID flow needs a nonce");
    u.searchParams.set("nonce", input.nonce);
  }
  return u.href;
}

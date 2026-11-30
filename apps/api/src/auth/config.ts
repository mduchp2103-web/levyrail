import type { RuntimeEnv } from "@levyrail/contracts";

type Env = Readonly<Record<string, string | undefined>>;

/** A configuration mistake of the sign-in settings. Names the variable, never its value. */
export class AuthConfigError extends Error {
  override readonly name = "AuthConfigError";
}

/**
 * Everything the sign-in, session and rate-limit code reads from the environment (ADR-005 §2.13,
 * §7; ADR-005a). Read once at start-up; a mistake refuses the start before any port is opened.
 */
export interface AuthConfig {
  /**
   * The auth pool's URL (a login role that is a member of `levyrail_auth` only). `null` only in
   * development: the pool then uses `DATABASE_URL` and sets the role itself.
   */
  readonly authDatabaseUrl: string | null;
  readonly sessionSecret: string;
  readonly ipHashKey: string;
  /** The dashboard origin, e.g. `https://app.levyrail.com`: scheme and host, no path. */
  readonly appOrigin: string;
  readonly trustedProxyHops: number;
  readonly email: { readonly provider: "fake" | "console" };
  readonly humanCheck:
    | { readonly kind: "fake" }
    | { readonly kind: "turnstile"; readonly secret: string; readonly hostname: string };
  readonly limits: {
    readonly ipPerMinute: number;
    readonly publicIpPerMinute: number;
    readonly magicLinkIpPerHour: number;
  };
}

const secret = (env: Env, name: string): string => {
  const v = env[name];
  if (v === undefined || Buffer.byteLength(v, "utf8") < 32)
    throw new AuthConfigError(`${name} must be set to at least 32 bytes`);
  return v;
};

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (!/^[0-9]{1,6}$/.test(raw)) throw new AuthConfigError(`${name} must be an integer`);
  const n = Number(raw);
  if (n < min || n > max)
    throw new AuthConfigError(`${name} must be between ${String(min)} and ${String(max)}`);
  return n;
}

function appOrigin(env: Env, mode: RuntimeEnv): string {
  const raw = env.LEVYRAIL_APP_ORIGIN;
  let url: URL | null = null;
  try {
    url = raw === undefined ? null : new URL(raw);
  } catch {
    url = null;
  }
  // The origin exactly as a browser writes it: no path, query, fragment, userinfo, trailing slash.
  if (url === null || url.origin !== raw)
    throw new AuthConfigError(
      "LEVYRAIL_APP_ORIGIN must be an origin such as https://app.example.com",
    );
  // The session cookie is `Secure`: outside development the dashboard is served over https only.
  if (url.protocol !== "https:" && !(mode === "development" && url.protocol === "http:"))
    throw new AuthConfigError("LEVYRAIL_APP_ORIGIN must be https");
  return raw;
}

/**
 * Reads and checks the sign-in settings. `mode` is the checked `LEVYRAIL_ENV`.
 *
 * Refused, by environment:
 * - any: a missing or short `LEVYRAIL_SESSION_SECRET` / `LEVYRAIL_IP_HASH_KEY`; the two being the
 *   same value (one leak must not open both); a bad origin or limit;
 * - outside development: `DATABASE_URL_AUTH` missing or equal to `DATABASE_URL` (ADR-005a: the
 *   sign-in functions run as another database role); the `console` e-mail sender (it prints
 *   sign-in links);
 * - production: the `fake` e-mail sender and the `fake` human check (staging may use both until
 *   the founder supplies a provider and Turnstile keys, ADR-005 §2.7).
 */
export function loadAuthConfig(env: Env, mode: RuntimeEnv, databaseUrl: string): AuthConfig {
  const sessionSecret = secret(env, "LEVYRAIL_SESSION_SECRET");
  const ipHashKey = secret(env, "LEVYRAIL_IP_HASH_KEY");
  if (sessionSecret === ipHashKey)
    throw new AuthConfigError("LEVYRAIL_IP_HASH_KEY must differ from LEVYRAIL_SESSION_SECRET");

  const authUrl = env.DATABASE_URL_AUTH;
  if (mode !== "development") {
    if (authUrl === undefined || authUrl === "")
      throw new AuthConfigError("DATABASE_URL_AUTH is required");
    if (authUrl === databaseUrl)
      throw new AuthConfigError("DATABASE_URL_AUTH must differ from DATABASE_URL");
  }

  const provider = env.LEVYRAIL_EMAIL_PROVIDER;
  if (provider !== "fake" && provider !== "console")
    throw new AuthConfigError("LEVYRAIL_EMAIL_PROVIDER must be set to a known provider");
  if (provider === "console" && mode !== "development")
    throw new AuthConfigError("LEVYRAIL_EMAIL_PROVIDER=console is allowed only in development");
  if (provider === "fake" && mode === "production")
    throw new AuthConfigError("LEVYRAIL_EMAIL_PROVIDER=fake is not allowed in production");

  const origin = appOrigin(env, mode);
  const check = env.LEVYRAIL_HUMAN_CHECK ?? "turnstile";
  let humanCheck: AuthConfig["humanCheck"];
  if (check === "fake") {
    if (mode === "production")
      throw new AuthConfigError("LEVYRAIL_HUMAN_CHECK=fake is not allowed in production");
    humanCheck = { kind: "fake" };
  } else if (check === "turnstile") {
    const turnstile = env.LEVYRAIL_TURNSTILE_SECRET;
    if (turnstile === undefined || turnstile.length < 16)
      throw new AuthConfigError("LEVYRAIL_TURNSTILE_SECRET is required");
    humanCheck = { kind: "turnstile", secret: turnstile, hostname: new URL(origin).hostname };
  } else throw new AuthConfigError("LEVYRAIL_HUMAN_CHECK must be turnstile or fake");

  return {
    authDatabaseUrl: authUrl === undefined || authUrl === "" ? null : authUrl,
    sessionSecret,
    ipHashKey,
    appOrigin: origin,
    trustedProxyHops: int(env, "LEVYRAIL_TRUSTED_PROXY_HOPS", 0, 0, 5),
    email: { provider },
    humanCheck,
    limits: {
      ipPerMinute: int(env, "LEVYRAIL_RL_IP_PER_MIN", 120, 1, 100_000),
      publicIpPerMinute: int(env, "LEVYRAIL_RL_PUBLIC_IP_PER_MIN", 60, 1, 100_000),
      magicLinkIpPerHour: int(env, "LEVYRAIL_RL_MAGIC_IP_PER_HOUR", 10, 1, 100_000),
    },
  };
}

import type { RuntimeEnv } from "@levyrail/contracts";
import { type ClientAddressSource, clientAddressSourceOf } from "./client-address.js";

type Env = Readonly<Record<string, string | undefined>>;

/** A configuration mistake of the sign-in settings. Names the variable, never its value. */
export class AuthConfigError extends Error {
  override readonly name = "AuthConfigError";
}

export interface SignInConfig {
  /**
   * The auth pool's URL (a login role that is a member of `levyrail_auth` only). `null` only in
   * development: the pool then uses `DATABASE_URL` and sets the role itself.
   */
  readonly authDatabaseUrl: string | null;
  /** The dashboard origin, e.g. `https://app.levyrail.com`: scheme and host, no path. */
  readonly appOrigin: string;
  /**
   * `outbox` (ADR-005 §8 item 1): nothing is sent; the end-to-end test reads the message through
   * a route that needs `e2eSecret`. Never in production.
   */
  readonly email:
    | { readonly provider: "fake" | "console" }
    | { readonly provider: "outbox"; readonly e2eSecret: string }
    /** The real provider (ADR-005 §8 item 6). `apiKey` is a secret: never logged or printed. */
    | { readonly provider: "resend"; readonly apiKey: string; readonly from: string };
  readonly humanCheck:
    | { readonly kind: "fake" }
    | { readonly kind: "turnstile"; readonly secret: string; readonly hostname: string };
  /** `LEVYRAIL_SIGNUPS_PER_IP_DAY` (ADR-005 §2.2, default 5): new accounts one IP may create per UTC day. */
  readonly signupsPerIpDay: number;
  /**
   * `false` when `LEVYRAIL_SIGNUPS_ENABLED=existing` (ADR-005 §8 item 3): sign-in is fully on, by
   * magic link and by Google/GitHub, for an address that already has an account; an address that
   * has none gets no account (the verify route answers `503`, nothing is written).
   */
  readonly signupsOpen: boolean;
  /**
   * `LEVYRAIL_SIGNIN_CODE_ENABLED` (ADR-005b, default `false`): the six-digit code in the sign-in
   * e-mail and its verify route, together. Off until the sign-in page has its field.
   */
  readonly signInCodeEnabled: boolean;
  /**
   * `LEVYRAIL_FREE_BUDGET_MICROS` (ADR-005 §2.2, default 5 000 000 = 5 USD): the limit of the sample
   * budget, in micro-units. A bigint: money is never a JS number (hard rule 1).
   */
  readonly freeBudgetMicros: bigint;
}

/**
 * Everything the sign-in, session and rate-limit code reads from the environment (ADR-005 §2.13,
 * §7; ADR-005a). Read once at start-up; a mistake refuses the start before any port is opened.
 */
export interface AuthConfig {
  readonly sessionSecret: string;
  readonly ipHashKey: string;
  readonly trustedProxyHops: number;
  /** `LEVYRAIL_CLIENT_ADDRESS_SOURCE` (ADR-005 §13): which address the per-address limits count; the chain by default. */
  readonly clientAddress: ClientAddressSource;
  /**
   * The login providers that are on (ADR-011 §2.7): a provider is on only when both of its
   * variables are set; `null` when none is. Google and GitHub only: Notion and Shopify are
   * connectors, whose routes do not exist yet.
   */
  readonly oauth: {
    readonly providers: Readonly<
      Partial<Record<"google" | "github", { clientId: string; clientSecret: string }>>
    >;
  } | null;
  /**
   * `LEVYRAIL_CHAT_CODE_KEY` decoded (F2 spec §4.15): the HMAC key of the chat link codes. `null`
   * when it is not set: the chat routes are then not registered, as without a session secret.
   */
  readonly chatCodeKey: Uint8Array | null;
  /**
   * `LEVYRAIL_TELEGRAM_WEBHOOK_SECRET` (F2 spec §6): what Telegram sends back in
   * `X-Telegram-Bot-Api-Secret-Token`; `null` when it is not set: the webhook route is then not
   * registered.
   */
  readonly telegramWebhookSecret: string | null;
  /**
   * `LEVYRAIL_CLIENT_ADDRESS_DIAG=true` (ADR-005 §13): the diagnostic route of the client address
   * through the web. It needs the secret `LEVYRAIL_E2E_SECRET` and is refused in production; `null`
   * when the variable is not `true`: the route does not exist.
   */
  readonly clientAddressDiag: { readonly secret: string } | null;
  /**
   * `null` when `LEVYRAIL_SIGNUPS_ENABLED=false` (docs/lev-005/deploy-spec.md §9): the magic-link
   * request answers 503, no e-mail provider, human check, origin or auth pool is needed. Sessions
   * and rate limits stay live.
   */
  readonly signIn: SignInConfig | null;
  /**
   * The human check and the web origin of `POST /public/plan-reservations` (ADR-022 §4). Independent of
   * the sign-ups switch (sign-ups can be off while a reservation is open). `null` while
   * `LEVYRAIL_PLAN_RESERVATIONS` is `off` (the default) and when the check is not configured (no
   * `LEVYRAIL_TURNSTILE_SECRET` for Turnstile, or no usable `LEVYRAIL_APP_ORIGIN`): the route then
   * answers `503`. With the switch `on`, a secret that is set must be valid (32 bytes), as for sign-in.
   */
  readonly reservations: {
    readonly humanCheck: SignInConfig["humanCheck"];
    readonly appOrigin: string;
  } | null;
  /**
   * The human check and the web origin of `POST /public/checks` (ADR-038), read from the same
   * variables as the reservation route's but with a switch of their own: `null` unless
   * `LEVYRAIL_PUBLIC_CHECK` is exactly `on`, and then also `null` when the check is not configured
   * (no `LEVYRAIL_TURNSTILE_SECRET` for Turnstile, or no usable `LEVYRAIL_APP_ORIGIN`); the routes
   * then answer `503`. A secret that is set must be valid (32 bytes). `LEVYRAIL_PLAN_RESERVATIONS`
   * has no part in it.
   */
  readonly publicCheck: AuthConfig["reservations"];
  /**
   * The web origin the public check's answers name for the browser (CORS), read apart from the
   * switch and from the human check: the result and the withdrawal stay live after a switch-off
   * (ADR-038 §2.1). `null` when `LEVYRAIL_APP_ORIGIN` is not a usable origin; never a start failure.
   */
  readonly publicCheckOrigin: string | null;
  readonly limits: {
    readonly ipPerMinute: number;
    readonly publicIpPerMinute: number;
    /** `LEVYRAIL_RL_KEY_PER_MIN` (ADR-005 §2.5): requests per API key or per session. */
    readonly keyPerMinute: number;
    readonly magicLinkIpPerHour: number;
    /** `LEVYRAIL_SIGNIN_MAIL_PER_DAY` (ADR-005 §20): 10 to 999 999; `null` when unset: no ceiling. */
    readonly signInMailPerDay: number | null;
    /** `LEVYRAIL_RL_VERIFY_IP_PER_HOUR` (ADR-005 §2.5, default 30): sign-in verifications per client per hour. */
    readonly verifyIpPerHour: number;
    /** `LEVYRAIL_FREE_MAX_KEYS` (ADR-005 §2.9): unrevoked API keys per org. */
    readonly maxLiveKeys: number;
    /** `LEVYRAIL_FREE_DAILY_ACTIONS` (ADR-005 §2.10): actions per org per UTC day (default 100). */
    readonly freeDailyActions: number;
    /** `LEVYRAIL_FREE_VERIFICATIONS_PER_DAY` (ADR-032 §3.8): verifications per org per UTC day (default 20). */
    readonly freeDailyVerifications: number;
    /** `LEVYRAIL_FREE_MAX_CLIENTS` (ADR-005 §12 item 10, default 3): client orgs per account. */
    readonly maxClients: number;
    /** `LEVYRAIL_RL_CLIENTS_PER_HOUR` (ADR-005 §12 item 11, default 30): adds and switches per person. */
    readonly clientsPerHour: number;
    /**
     * `LEVYRAIL_SANDBOX_BUDGET_MICROS` (ADR-014 §2.2, default 1 000 000): the limit of the sandbox
     * budget an org gets on its first sandbox hold, in micro-units. A bigint: money is never a JS
     * number (hard rule 1). The server's setting, never a request field.
     */
    readonly sandboxBudgetMicros: bigint;
  };
}

const secret = (env: Env, name: string): string => {
  const v = env[name];
  if (v === undefined || Buffer.byteLength(v, "utf8") < 32)
    throw new AuthConfigError(`${name} must be set to at least 32 bytes`);
  return v;
};

/**
 * The chat link code key: optional, but when it is set it is 32 bytes or more of base64 (what
 * Render's generator makes, like the API key pepper) and it is not the value of another key: one
 * leak must not open two things. The message names the variable and never the value.
 */
function chatCodeKeyOf(env: Env, others: readonly string[]): Uint8Array | null {
  const raw = env.LEVYRAIL_CHAT_CODE_KEY;
  if (raw === undefined) return null;
  if (!/^[A-Za-z0-9+/_-]{43,}={0,2}$/.test(raw) || Buffer.from(raw, "base64").length < 32)
    throw new AuthConfigError("LEVYRAIL_CHAT_CODE_KEY must be at least 32 bytes, base64");
  if (others.includes(raw))
    throw new AuthConfigError("LEVYRAIL_CHAT_CODE_KEY must differ from the other keys");
  return new Uint8Array(Buffer.from(raw, "base64"));
}

const LOGIN_PROVIDER_VARS = [
  ["google", "LEVYRAIL_OAUTH_GOOGLE"],
  ["github", "LEVYRAIL_OAUTH_GITHUB"],
] as const;

/**
 * ADR-011 §2.7: a provider is on only when both `…_CLIENT_ID` and `…_CLIENT_SECRET` are set; one
 * without the other stops the start-up (a half-set pair is a typo, not "off"); both empty is off. Each is a single
 * token of printable characters; the secret is never the client id (one pasted into both). The
 * messages name the variables and never a value.
 */
function oauthOf(env: Env): AuthConfig["oauth"] {
  const providers: Record<string, { clientId: string; clientSecret: string }> = {};
  for (const [provider, prefix] of LOGIN_PROVIDER_VARS) {
    const idName = `${prefix}_CLIENT_ID`;
    const secretName = `${prefix}_CLIENT_SECRET`;
    const id = env[idName];
    const secret = env[secretName];
    if (id === undefined && secret === undefined) continue;
    // A Blueprint asks for a `sync: false` value and may leave it empty: both empty is "off".
    if (id?.trim() === "" && secret?.trim() === "") continue;
    for (const [name, value] of [
      [idName, id],
      [secretName, secret],
    ] as const) {
      if (value === undefined)
        throw new AuthConfigError(
          `${name} is required with ${idName === name ? secretName : idName}`,
        );
      if (!/^[!-~]{8,512}$/.test(value))
        throw new AuthConfigError(`${name} must be 8 to 512 printable characters, no spaces`);
    }
    if (id === secret) throw new AuthConfigError(`${secretName} must not equal ${idName}`);
    providers[provider] = { clientId: id as string, clientSecret: secret as string };
  }
  return Object.keys(providers).length === 0 ? null : { providers };
}

/**
 * `LEVYRAIL_TELEGRAM_WEBHOOK_SECRET` is typed by the founder and given to Telegram with
 * `setWebhook(secret_token)`, which allows only A-Z, a-z, 0-9, `_` and `-` (1 to 256): not the
 * base64 that Render generates. At least 32 characters (it is the only thing that proves a call
 * comes from Telegram), and never the value of another secret: one leak must not open two things.
 * The message names the variable and never the value.
 */
function telegramWebhookSecretOf(env: Env, others: readonly string[]): string | null {
  const raw = env.LEVYRAIL_TELEGRAM_WEBHOOK_SECRET;
  if (raw === undefined) return null;
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(raw))
    throw new AuthConfigError(
      "LEVYRAIL_TELEGRAM_WEBHOOK_SECRET must be 32 to 256 characters of A-Z, a-z, 0-9, _ and -",
    );
  if (others.includes(raw))
    throw new AuthConfigError("LEVYRAIL_TELEGRAM_WEBHOOK_SECRET must differ from the other keys");
  // The route redeems link codes, which are checked with the chat key: without it the webhook is
  // not registered, so a secret alone would be a bot that silently never answers.
  if (env.LEVYRAIL_CHAT_CODE_KEY === undefined)
    throw new AuthConfigError("LEVYRAIL_TELEGRAM_WEBHOOK_SECRET needs LEVYRAIL_CHAT_CODE_KEY");
  return raw;
}

function int(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (!/^[0-9]{1,6}$/.test(raw)) throw new AuthConfigError(`${name} must be an integer`);
  const n = Number(raw);
  if (n < min || n > max)
    throw new AuthConfigError(`${name} must be between ${String(min)} and ${String(max)}`);
  return n;
}

/** A switch that is off unless it is exactly `true`; `false` is the same as unset; anything else is refused. */
function flag(env: Env, name: string): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "false") return false;
  if (raw === "true") return true;
  throw new AuthConfigError(`${name} must be true or false`);
}

/** A positive whole amount of micro-units, as a bigint (hard rule 1: money is never a `number`). */
function micros(env: Env, name: string, fallback: bigint, max: bigint): bigint {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (!/^[0-9]{1,18}$/.test(raw))
    throw new AuthConfigError(`${name} must be a whole number of micro-units`);
  const n = BigInt(raw);
  if (n < 1n || n > max)
    throw new AuthConfigError(`${name} must be between 1 and ${max.toString()}`);
  return n;
}

function appOrigin(env: Env, mode: RuntimeEnv): string {
  const raw = env.LEVYRAIL_APP_ORIGIN;
  let url: URL | null;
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

/** The login role a connection URL names, or null when it is not a PostgreSQL URL with one. */
export function urlUser(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return null;
    // pg also takes the role as a `user` parameter: the last one given wins over the userinfo,
    // and an empty one falls back to it. Read here exactly as pg-connection-string reads it.
    const user = url.searchParams.getAll("user").at(-1) || decodeURIComponent(url.username);
    return user === "" ? null : user;
  } catch {
    return null;
  }
}

/** An `options` parameter as pg sees it: the key is percent-decoded before it is compared. */
function hasOptions(raw: string): boolean {
  try {
    return new URL(raw).searchParams.has("options");
  } catch {
    return false;
  }
}

/**
 * The session limits the API pools send themselves (apps/api/src/main.ts). node-postgres merges
 * the parsed URL over the explicit settings, so the same name as a URL parameter would replace
 * the pool's value: a pasted `?idle_in_transaction_session_timeout=120000` would bring back the
 * long idle transaction the kill switch waits behind (issue #458).
 */
const POOL_LIMITS = [
  "statement_timeout",
  "lock_timeout",
  "idle_in_transaction_session_timeout",
] as const;

/** True when a connection URL carries one of the pools' own limits as a parameter. */
export function urlSetsPoolLimit(raw: string): boolean {
  try {
    const params = new URL(raw).searchParams;
    return POOL_LIMITS.some((name) => params.has(name));
  } catch {
    return false;
  }
}

function authDatabaseUrl(env: Env, mode: RuntimeEnv, databaseUrl: string): string | null {
  const raw = env.DATABASE_URL_AUTH;
  const unset = raw === undefined || raw === "";
  if (mode === "development" && (unset || raw === databaseUrl)) {
    // One URL: the pool sets the role through `options`, which an `options` in the URL would
    // silently replace (pg merges the parsed URL over the explicit settings).
    if (/[?&]options=/i.test(databaseUrl) || hasOptions(databaseUrl))
      throw new AuthConfigError(
        "DATABASE_URL must not carry options when DATABASE_URL_AUTH is not set",
      );
    return null;
  }
  if (unset) throw new AuthConfigError("DATABASE_URL_AUTH is required");
  const user = urlUser(raw);
  if (user === null)
    throw new AuthConfigError("DATABASE_URL_AUTH must be a postgres:// URL that names a role");
  if (urlSetsPoolLimit(raw))
    throw new AuthConfigError(
      "DATABASE_URL_AUTH must not set statement_timeout, lock_timeout or idle_in_transaction_session_timeout",
    );
  // ADR-005a: the sign-in functions run as another login role. Compared by role, not as text:
  // the same role spelled `postgresql://`, with a port or a parameter is still the same role.
  const runtimeUser = urlUser(databaseUrl);
  // A role that cannot be read cannot be compared: pg would take it from PGUSER or the system.
  if (runtimeUser === null)
    throw new AuthConfigError("DATABASE_URL must name its role when DATABASE_URL_AUTH is set");
  if (raw === databaseUrl || user === runtimeUser)
    throw new AuthConfigError("DATABASE_URL_AUTH must name another role than DATABASE_URL");
  return raw;
}

/**
 * The secret of the outbox route (ADR-005 §8 item 1). Its own value: whoever holds it reads
 * sign-in links, so a leak of it must not also open sessions or reverse the IP hashes.
 */
function e2eSecret(env: Env): string {
  const value = env.LEVYRAIL_E2E_SECRET;
  if (value === undefined || Buffer.byteLength(value, "utf8") < 32)
    throw new AuthConfigError(
      "LEVYRAIL_E2E_SECRET must be set to at least 32 bytes with LEVYRAIL_EMAIL_PROVIDER=outbox",
    );
  if (value === env.LEVYRAIL_SESSION_SECRET || value === env.LEVYRAIL_IP_HASH_KEY)
    throw new AuthConfigError(
      "LEVYRAIL_E2E_SECRET must differ from LEVYRAIL_SESSION_SECRET and LEVYRAIL_IP_HASH_KEY",
    );
  return value;
}

/**
 * `LEVYRAIL_CLIENT_ADDRESS_DIAG` (ADR-005 §13): `true` registers `GET /public/diag/client-address`,
 * which answers only to `LEVYRAIL_E2E_SECRET` (32 bytes or more, not the session secret nor the IP
 * hash key). Never in production, set or not by mistake: the start-up refuses. Any other value than
 * `true`, `false` or unset is refused too, so a typo does not read as "off".
 */
function clientAddressDiagOf(env: Env, mode: RuntimeEnv): { readonly secret: string } | null {
  const flag = env.LEVYRAIL_CLIENT_ADDRESS_DIAG;
  if (flag === undefined || flag === "false") return null;
  if (flag !== "true")
    throw new AuthConfigError("LEVYRAIL_CLIENT_ADDRESS_DIAG must be true or false");
  if (mode === "production")
    throw new AuthConfigError("LEVYRAIL_CLIENT_ADDRESS_DIAG must not be set to true in production");
  const value = env.LEVYRAIL_E2E_SECRET;
  if (value === undefined || Buffer.byteLength(value, "utf8") < 32)
    throw new AuthConfigError(
      "LEVYRAIL_E2E_SECRET must be set to at least 32 bytes with LEVYRAIL_CLIENT_ADDRESS_DIAG=true",
    );
  if (value === env.LEVYRAIL_SESSION_SECRET || value === env.LEVYRAIL_IP_HASH_KEY)
    throw new AuthConfigError(
      "LEVYRAIL_E2E_SECRET must differ from LEVYRAIL_SESSION_SECRET and LEVYRAIL_IP_HASH_KEY",
    );
  return { secret: value };
}

/**
 * Every value of the environment that is a secret by its name, for the check that the forward secret differs
 * from all of them. By name, not by a hand-kept list, so a secret added later is covered (ADR-005 §13 item 5).
 */
export function otherSecretsOf(env: Env): string[] {
  const secretName = /^LEVYRAIL_\w*(SECRET|SECRETS|KEY|KEYS|KEK|TOKEN|TOKENS|PEPPER|PASSWORD)$/;
  return Object.entries(env)
    .filter(
      ([k, v]) =>
        k !== "LEVYRAIL_WEB_FORWARD_SECRET" &&
        k !== "LEVYRAIL_MCP_FORWARD_SECRET" &&
        secretName.test(k) &&
        v !== undefined &&
        v !== "",
    )
    .map(([, v]) => v as string);
}

/**
 * `LEVYRAIL_CLIENT_ADDRESS_SOURCE` and `LEVYRAIL_WEB_FORWARD_SECRET` (ADR-005 §13 items 4 and 5): the start-up
 * refuses a typo, a short or non-ASCII secret and a secret equal to another one; the message names the
 * variable, never the value.
 */
function clientAddressOf(env: Env, others: readonly string[]): ClientAddressSource {
  try {
    return clientAddressSourceOf(
      env,
      others.filter((o) => o !== ""),
    );
  } catch (e) {
    throw new AuthConfigError(
      e instanceof Error ? e.message : "LEVYRAIL_CLIENT_ADDRESS_SOURCE is invalid",
    );
  }
}

/**
 * `LEVYRAIL_RESEND_API_KEY` (ADR-005 §8 item 6). It travels in an `Authorization` header, so it is
 * visible ASCII only: a pasted space, line break or quote is refused here, at start-up, instead of
 * as a failed send after the first sign-in. The message never repeats the value.
 */
function resendApiKey(env: Env): string {
  const value = env.LEVYRAIL_RESEND_API_KEY;
  if (value === undefined || !/^[\x21-\x7e]{16,256}$/.test(value))
    throw new AuthConfigError(
      "LEVYRAIL_RESEND_API_KEY must be set with LEVYRAIL_EMAIL_PROVIDER=resend: 16 to 256 visible ASCII characters, no spaces",
    );
  // One leak must not open two things: the key is its own value.
  if (
    value === env.LEVYRAIL_SESSION_SECRET ||
    value === env.LEVYRAIL_IP_HASH_KEY ||
    value === env.LEVYRAIL_TURNSTILE_SECRET ||
    value === env.LEVYRAIL_E2E_SECRET
  )
    throw new AuthConfigError(
      "LEVYRAIL_RESEND_API_KEY must differ from the session, IP hash, Turnstile and end-to-end secrets",
    );
  return value;
}

// Dot-separated runs before the `@`; labels that neither start nor end with a hyphen; a last
// label of letters. Every input is at most 200 characters (checked first), so no repeat runs long.
const LOCAL_PART = "[A-Za-z0-9_+-]+(?:\\.[A-Za-z0-9_+-]+)*";
const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const ADDRESS = `${LOCAL_PART}@${LABEL}(?:\\.${LABEL}){0,7}\\.[A-Za-z]{2,63}`;
/** `login@mail.example.com` or `Name <login@mail.example.com>`; one line, one address. */
const EMAIL_FROM = new RegExp(`^(?:${ADDRESS}|[A-Za-z0-9][A-Za-z0-9 ._-]{0,62} <${ADDRESS}>)$`);

/**
 * `LEVYRAIL_EMAIL_FROM` (ADR-005 §8 item 6): the sender of every sign-in message. One address,
 * with or without a display name; nothing that could add a second address or a header line.
 */
function emailFrom(env: Env): string {
  const value = env.LEVYRAIL_EMAIL_FROM;
  if (value === undefined || value.length > 200 || !EMAIL_FROM.test(value))
    throw new AuthConfigError(
      "LEVYRAIL_EMAIL_FROM must be set with LEVYRAIL_EMAIL_PROVIDER=resend: login@mail.example.com or Name <login@mail.example.com>",
    );
  return value;
}

/**
 * Where the `fake` e-mail sender and the `fake` human check may run (ADR-005 §8 item 2). Named,
 * not "everything but production": an environment added later gets no fake until it is listed.
 */
const FAKES_ALLOWED: readonly RuntimeEnv[] = ["development", "staging"];

function signIn(env: Env, mode: RuntimeEnv, databaseUrl: string): SignInConfig | null {
  const enabled = env.LEVYRAIL_SIGNUPS_ENABLED ?? "true";
  if (enabled !== "true" && enabled !== "false" && enabled !== "existing")
    throw new AuthConfigError("LEVYRAIL_SIGNUPS_ENABLED must be true, false or existing");
  // Read before anything can return: a wrong value is refused whether sign-in is on or not.
  const signInCodeEnabled = flag(env, "LEVYRAIL_SIGNIN_CODE_ENABLED");

  const check = env.LEVYRAIL_HUMAN_CHECK ?? "turnstile";
  if (check !== "fake" && check !== "turnstile")
    throw new AuthConfigError("LEVYRAIL_HUMAN_CHECK must be turnstile or fake");
  // ADR-005 §8 item 2: the end-to-end test on staging cannot solve a real challenge.
  if (check === "fake" && !FAKES_ALLOWED.includes(mode))
    throw new AuthConfigError(
      "LEVYRAIL_HUMAN_CHECK=fake is allowed only in development and staging",
    );
  // Before the switch: a fake check in production is refused whatever the switch says.
  if (enabled === "false") return null;

  const provider = env.LEVYRAIL_EMAIL_PROVIDER;
  if (
    provider !== "fake" &&
    provider !== "console" &&
    provider !== "outbox" &&
    provider !== "resend"
  )
    throw new AuthConfigError("LEVYRAIL_EMAIL_PROVIDER must be set to a known provider");
  // ADR-005 §2.13, §8 item 2 and deploy-spec §4: `console` prints sign-in links into the log and
  // is a development tool; `fake` sends nothing and may also run on staging. `resend`, the real
  // provider (§8 item 6), may run anywhere; production without it sets
  // LEVYRAIL_SIGNUPS_ENABLED=false. (`outbox` in production was refused in loadAuthConfig,
  // whatever the sign-ups switch says.)
  if (provider === "console" && mode !== "development")
    throw new AuthConfigError(
      "LEVYRAIL_EMAIL_PROVIDER=console is allowed only in development (or set LEVYRAIL_SIGNUPS_ENABLED=false)",
    );
  if (provider === "fake" && !FAKES_ALLOWED.includes(mode))
    throw new AuthConfigError(
      "LEVYRAIL_EMAIL_PROVIDER=fake is allowed only in development and staging (or set LEVYRAIL_SIGNUPS_ENABLED=false)",
    );

  const email: SignInConfig["email"] =
    provider === "outbox"
      ? { provider, e2eSecret: e2eSecret(env) }
      : provider === "resend"
        ? { provider, apiKey: resendApiKey(env), from: emailFrom(env) }
        : { provider };

  const origin = appOrigin(env, mode);
  const humanCheck: SignInConfig["humanCheck"] =
    check === "fake"
      ? { kind: "fake" }
      : {
          kind: "turnstile",
          secret: secret(env, "LEVYRAIL_TURNSTILE_SECRET"),
          hostname: new URL(origin).hostname,
        };

  return {
    authDatabaseUrl: authDatabaseUrl(env, mode, databaseUrl),
    appOrigin: origin,
    email,
    humanCheck,
    signupsPerIpDay: int(env, "LEVYRAIL_SIGNUPS_PER_IP_DAY", 5, 1, 10_000),
    signupsOpen: enabled === "true",
    signInCodeEnabled,
    freeBudgetMicros: micros(
      env,
      "LEVYRAIL_FREE_BUDGET_MICROS",
      5_000_000n,
      1_000_000_000_000_000n,
    ),
  };
}

/**
 * ADR-022 §4: the human check of the reservation route. Unconfigured is `null` (the route answers
 * `503`), never a start failure, so a production API without the secret still starts. A check kind
 * that the environment does not allow is refused by `signIn()` before this runs.
 */
function reservations(env: Env, mode: RuntimeEnv): AuthConfig["reservations"] {
  // ADR-022 §4, §6 item 3: the route does not go live before the erase script and the approved
  // consent text are in place. Off (the default) answers 503; it is turned on by hand in the dashboard.
  const switchValue = env.LEVYRAIL_PLAN_RESERVATIONS ?? "off";
  if (switchValue !== "off" && switchValue !== "on")
    throw new AuthConfigError("LEVYRAIL_PLAN_RESERVATIONS must be off or on");
  if (switchValue === "off") return null;
  return humanCheckAndOrigin(env, mode);
}

/**
 * The human check and the web origin that a public route takes from the environment (the switch of
 * each route is read by its caller). Unconfigured is `null`, never a start failure. A check kind that
 * the environment does not allow is refused by `signIn()` before this runs.
 */
function humanCheckAndOrigin(env: Env, mode: RuntimeEnv): AuthConfig["reservations"] {
  // Additive: a missing or malformed origin leaves the route at 503 and never stops the start (it
  // did not matter before this route, with sign-ups off); sign-in still refuses a bad origin.
  let origin: string;
  try {
    origin = appOrigin(env, mode);
  } catch {
    return null;
  }
  const check = env.LEVYRAIL_HUMAN_CHECK ?? "turnstile";
  if (check === "fake") return { humanCheck: { kind: "fake" }, appOrigin: origin };
  if (env.LEVYRAIL_TURNSTILE_SECRET === undefined) return null;
  return {
    humanCheck: {
      kind: "turnstile",
      secret: secret(env, "LEVYRAIL_TURNSTILE_SECRET"),
      hostname: new URL(origin).hostname,
    },
    appOrigin: origin,
  };
}

/** ADR-038: the origin of the public check's answers, whatever its switch says. */
function publicCheckOrigin(env: Env, mode: RuntimeEnv): string | null {
  try {
    return appOrigin(env, mode);
  } catch {
    return null;
  }
}

/**
 * ADR-038: the human check of the public check. Only the exact value `on` of `LEVYRAIL_PUBLIC_CHECK`
 * reads it (anything else is off, as in `main.ts`); it does not depend on `LEVYRAIL_PLAN_RESERVATIONS`.
 */
function publicCheck(env: Env, mode: RuntimeEnv): AuthConfig["publicCheck"] {
  if (env.LEVYRAIL_PUBLIC_CHECK !== "on") return null;
  return humanCheckAndOrigin(env, mode);
}

/**
 * The one start-up line that says why the public check answers `503` although it is switched on
 * (ADR-038): no configured human check. Names the settings, never a value. `null` when the switch is
 * not `on` or the check is configured.
 */
export function publicCheckStartupNote(
  env: Env,
  config: Pick<AuthConfig, "publicCheck">,
): string | null {
  if (env.LEVYRAIL_PUBLIC_CHECK !== "on" || config.publicCheck !== null) return null;
  return "LEVYRAIL_PUBLIC_CHECK is on but no human check is configured (LEVYRAIL_TURNSTILE_SECRET and a valid LEVYRAIL_APP_ORIGIN): the public check answers 503";
}

/**
 * Reads and checks the sign-in settings. `mode` is the checked `LEVYRAIL_ENV`.
 *
 * Refused:
 * - any environment: a missing or short `LEVYRAIL_SESSION_SECRET` / `LEVYRAIL_IP_HASH_KEY`; the
 *   two being the same value (one leak must not open both); a bad limit;
 * - outside development: `LEVYRAIL_TRUSTED_PROXY_HOPS` not set (behind a proxy the default 0
 *   would count every client as the proxy: one shared limit; the operator states it);
 * - with sign-in enabled (the default): a bad origin; a missing or short Turnstile secret; and
 *   outside development the `console` e-mail sender and a `DATABASE_URL_AUTH` that is missing or
 *   names the role of `DATABASE_URL` (ADR-005a); in production the `fake` e-mail sender and the
 *   `fake` human check (ADR-005 §8 item 2: both may run on staging); with the `resend` sender
 *   (§8 item 6) a missing or malformed `LEVYRAIL_RESEND_API_KEY` or `LEVYRAIL_EMAIL_FROM`;
 * - also with sign-ups off (ADR-005 §8 item 1): the `outbox` sender in production, or anywhere
 *   without a `LEVYRAIL_E2E_SECRET` of 32 bytes that differs from the two secrets above; and in
 *   production `LEVYRAIL_E2E_SECRET` present at all, also empty.
 */
export function loadAuthConfig(env: Env, mode: RuntimeEnv, databaseUrl: string): AuthConfig {
  const sessionSecret = secret(env, "LEVYRAIL_SESSION_SECRET");
  const ipHashKey = secret(env, "LEVYRAIL_IP_HASH_KEY");
  if (sessionSecret === ipHashKey)
    throw new AuthConfigError("LEVYRAIL_IP_HASH_KEY must differ from LEVYRAIL_SESSION_SECRET");
  // Whatever the sign-ups switch says (a variable copied from staging): production has no
  // outbox and no key to one, and an outbox anywhere has its secret.
  if (mode === "production" && env.LEVYRAIL_E2E_SECRET !== undefined)
    throw new AuthConfigError("LEVYRAIL_E2E_SECRET must not be set in production");
  if (env.LEVYRAIL_EMAIL_PROVIDER === "outbox") {
    if (mode === "production")
      throw new AuthConfigError("LEVYRAIL_EMAIL_PROVIDER=outbox is not allowed in production");
    e2eSecret(env);
  }
  if (mode !== "development" && env.LEVYRAIL_TRUSTED_PROXY_HOPS === undefined)
    throw new AuthConfigError("LEVYRAIL_TRUSTED_PROXY_HOPS must be set (0 when no proxy)");

  return {
    sessionSecret,
    ipHashKey,
    chatCodeKey: chatCodeKeyOf(env, [sessionSecret, ipHashKey, env.LEVYRAIL_API_KEY_PEPPER ?? ""]),
    telegramWebhookSecret: telegramWebhookSecretOf(env, [
      sessionSecret,
      ipHashKey,
      env.LEVYRAIL_API_KEY_PEPPER ?? "",
      env.LEVYRAIL_CHAT_CODE_KEY ?? "",
    ]),
    clientAddressDiag: clientAddressDiagOf(env, mode),
    trustedProxyHops: int(env, "LEVYRAIL_TRUSTED_PROXY_HOPS", 0, 0, 5),
    clientAddress: clientAddressOf(env, otherSecretsOf(env)),
    oauth: oauthOf(env),
    signIn: signIn(env, mode, databaseUrl),
    reservations: reservations(env, mode),
    publicCheck: publicCheck(env, mode),
    publicCheckOrigin: publicCheckOrigin(env, mode),
    limits: {
      ipPerMinute: int(env, "LEVYRAIL_RL_IP_PER_MIN", 120, 1, 100_000),
      publicIpPerMinute: int(env, "LEVYRAIL_RL_PUBLIC_IP_PER_MIN", 60, 1, 100_000),
      keyPerMinute: int(env, "LEVYRAIL_RL_KEY_PER_MIN", 60, 1, 100_000),
      magicLinkIpPerHour: int(env, "LEVYRAIL_RL_MAGIC_IP_PER_HOUR", 10, 1, 100_000),
      signInMailPerDay:
        env.LEVYRAIL_SIGNIN_MAIL_PER_DAY === undefined
          ? null
          : int(env, "LEVYRAIL_SIGNIN_MAIL_PER_DAY", 10, 10, 999_999),
      verifyIpPerHour: int(env, "LEVYRAIL_RL_VERIFY_IP_PER_HOUR", 30, 1, 100_000),
      maxLiveKeys: int(env, "LEVYRAIL_FREE_MAX_KEYS", 10, 1, 1000),
      // ADR-005 §2.10 (#515): actions an org may create per UTC day. 0 is allowed (a deliberate
      // "closed" setting); unset is the ADR's default, never "no quota". The most `int` reads is six
      // digits, inside the 0 to 1 000 000 that `ApiDeps.dailyActionLimit` accepts.
      freeDailyActions: int(env, "LEVYRAIL_FREE_DAILY_ACTIONS", 100, 0, 999_999),
      // ADR-032 §3.8: 20 by default, and 0 is a deliberate "closed" setting, as for actions.
      freeDailyVerifications: int(env, "LEVYRAIL_FREE_VERIFICATIONS_PER_DAY", 20, 0, 999_999),
      maxClients: int(env, "LEVYRAIL_FREE_MAX_CLIENTS", 3, 1, 1000),
      clientsPerHour: int(env, "LEVYRAIL_RL_CLIENTS_PER_HOUR", 30, 1, 100_000),
      sandboxBudgetMicros: micros(
        env,
        "LEVYRAIL_SANDBOX_BUDGET_MICROS",
        1_000_000n,
        1_000_000_000_000_000n,
      ),
    },
  };
}

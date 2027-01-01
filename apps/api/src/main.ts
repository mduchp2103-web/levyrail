import { type TokenKeys, TokenKeyError, loadTokenKeys } from "@levyrail/actions-core";
import { serve } from "@hono/node-server";
import { RuntimeEnvError } from "@levyrail/contracts";
import { ReceiptIssuer } from "@levyrail/contracts/api";
import {
  type Db,
  ConnectorKeyError,
  KILL_SWITCH_WAIT_MS,
  PiiKeyError,
  connectorKeyFromEnv,
  createPinnedPool,
  kekFromEnv,
  sealSlackInstallationSecret,
} from "@levyrail/db";
import * as schema from "@levyrail/db";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { parseAnchorAddresses } from "./anchor-addresses.js";
import { createApp } from "./app.js";
import {
  AuthConfigError,
  type SignInConfig,
  loadAuthConfig,
  publicCheckStartupNote,
  urlSetsPoolLimit,
} from "./auth/config.js";
import { type EmailSender, OutboxEmailSender, consoleEmailSender } from "./auth/email-sender.js";
import { fakeHumanCheck, turnstileHumanCheck } from "./auth/human-check.js";
import { RESERVATION_HUMAN_CHECK_ACTION } from "./routes/plan-reservations.js";
import { PUBLIC_CHECK_HUMAN_CHECK_ACTION } from "./routes/public-checks.js";
import { resendEmailSender } from "./auth/resend-sender.js";
import { dbBrandingStore } from "./db-branding-store.js";
import { dbClientsStore } from "./db-clients-store.js";
import { dbConnectFlowStore } from "./db-connect-flow-store.js";
import { dbWoocommerceConnectStore } from "./db-woocommerce-connect-store.js";
import { ownerFromEnv } from "./owner/wiring.js";
import { mailchimpConnectEnabled } from "./mailchimp-connect-config.js";
import { vatInfoEnabled } from "./vat-info-config.js";
import { woocommerceConnectEnabled } from "./woocommerce-connect/config.js";
import { dbReportExportStore } from "./db-report-export-store.js";
import { dbSlackInstallStore } from "./db-slack-install-store.js";
import { dbWebhookStore } from "./db-webhook-store.js";
import {
  ConnectConfigError,
  boundedConnectFetch,
  connectClientsFromEnv,
} from "./routes/connect-providers.js";
import { slackClientFromEnv, slackInstallOffNotice } from "./routes/slack-install-provider.js";
import { serverErrorLog } from "./server-error.js";
import { type RoleGate, RoleGuardError, startRoleGate } from "./role-guard.js";
import { slackOtherSecretsOf, slackSigningSecretOf } from "./routes/slack-webhook.js";
import { StartupError, checkApiStartup } from "./startup.js";
import { VerifyHashKeyError, verifyHashKeyFromEnv } from "./verification-ports.js";

type Env = Readonly<Record<string, string | undefined>>;

/** A configuration mistake. The message names the variable, never its value. */
export class ApiConfigError extends Error {
  override readonly name = "ApiConfigError";
}

export interface ApiConfig {
  readonly databaseUrl: string;
  readonly apiKeyPepper: string;
  readonly port: number;
  /** Upper bound of the connection pool (Brief 34 B6: the pool is always bounded). */
  readonly poolMax: number;
  readonly costCurrency: string;
  /** Budget of one request, ms. The same value ends its statements in the database. */
  readonly requestTimeoutMs: number;
  /** `LEVYRAIL_MAX_IN_FLIGHT` (ADR-005 §16, default 200, 10 to 5000): requests handled at once; over it a 503 with `Retry-After`. */
  readonly maxInFlight: number;
  /**
   * `LEVYRAIL_KILL_SWITCH_WAIT_MS` (docs/lev-012/spec.md §5.1, default 20 000): the most a kill
   * switch setter waits for its locks. The route still holds it under the request budget.
   */
  readonly killSwitchWaitMs: number;
  /**
   * `LEVYRAIL_TOKEN_KEYS` and `LEVYRAIL_TOKEN_ACTIVE_KID` (ADR-007 §2.3): the signing keys of
   * execution tokens. Null when neither is set: the token route then answers 503.
   */
  readonly tokenKeys: TokenKeys | null;
  /**
   * `LEVYRAIL_EXECUTION_TOKEN_TTL_SECONDS` (ADR-007 §2.3): the most an execution token may live,
   * 1 to 600, default 600. A deployment may only lower it.
   */
  readonly tokenTtlSeconds: number;
  /**
   * `LEVYRAIL_RECEIPT_ISSUER` (ADR-018a §2.2): the API's public origin, as the keys of the
   * database name it. Null when not set: the keys route then answers 503. A value that is set
   * and wrong refuses the start.
   */
  readonly receiptIssuer: string | null;
}

/**
 * The idle-in-transaction limit of the runtime login roles (15 s: `RUNTIME_LIMITS` of the release
 * job, issue #435; infra/test compares the two). A value sent at connect time replaces the role's
 * default, so the pools never send a longer one (issue #458): a transaction left idle holds the
 * lock a kill switch setter waits on.
 */
export const IDLE_IN_TRANSACTION_MAX_MS = 15_000;

/**
 * What both pools send: 2 x the request budget, at most the roles' limit. Always sent, so a login
 * without the role default (development, tests) is limited too.
 */
const idleInTransactionMs = (config: ApiConfig): number =>
  Math.min(2 * config.requestTimeoutMs, IDLE_IN_TRANSACTION_MAX_MS);

/**
 * How long a connection in use may be silent before it is ended on this side: a little over the longest
 * the database itself allows, so on a working path the database's own limit always answers first. A kill
 * switch setter raises its own limits to `killSwitchWaitMs` (docs/lev-012/spec.md §5.1): that counts too.
 */
export const silentMs = (config: ApiConfig): number =>
  Math.max(config.requestTimeoutMs, idleInTransactionMs(config), config.killSwitchWaitMs) + 2_000;

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (!/^[0-9]{1,6}$/.test(raw)) throw new ApiConfigError(`${name} must be an integer`);
  const n = Number(raw);
  if (n < min || n > max)
    throw new ApiConfigError(`${name} must be between ${String(min)} and ${String(max)}`);
  return n;
}

/** Both variables or neither: half a configuration would sign nothing and look configured. */
function tokenKeysOf(env: Env): TokenKeys | null {
  if (env.LEVYRAIL_TOKEN_KEYS === undefined && env.LEVYRAIL_TOKEN_ACTIVE_KID === undefined)
    return null;
  try {
    return loadTokenKeys(env);
  } catch (e) {
    // The message names the variable, never a key (`TokenKeyError`).
    if (e instanceof TokenKeyError) throw new ApiConfigError(e.message);
    throw e;
  }
}

/** The issuer of receipt keys: the same check as `receipt_signing_keys_issuer` (the contract's). */
function receiptIssuerOf(env: Env): string | null {
  const raw = env.LEVYRAIL_RECEIPT_ISSUER;
  if (raw === undefined || raw === "") return null;
  // The contract admits http://localhost for development only; a production JWKS names https.
  if (
    !ReceiptIssuer.safeParse(raw).success ||
    (!raw.startsWith("https://") && env.LEVYRAIL_ENV !== "development")
  )
    throw new ApiConfigError(
      "LEVYRAIL_RECEIPT_ISSUER must be an https origin (no path, no trailing slash)",
    );
  return raw;
}

/**
 * Reads the API's configuration from the environment (rule 16). The start-up check runs first,
 * so a development variable outside development refuses the start before anything else is read.
 */
export function loadApiConfig(env: Env): ApiConfig {
  checkApiStartup(env);
  const databaseUrl = env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === "")
    throw new ApiConfigError("DATABASE_URL is required");
  // The pools send these limits themselves; a URL parameter of the same name would win (#458).
  if (urlSetsPoolLimit(databaseUrl))
    throw new ApiConfigError(
      "DATABASE_URL must not set statement_timeout, lock_timeout or idle_in_transaction_session_timeout",
    );
  const apiKeyPepper = env.LEVYRAIL_API_KEY_PEPPER;
  // Spec LEV-005 §1.4: 32 random bytes, base64. Length as text is not enough ("   …" passes it).
  if (
    apiKeyPepper === undefined ||
    !/^[A-Za-z0-9+/_-]{43,}={0,2}$/.test(apiKeyPepper) ||
    Buffer.from(apiKeyPepper, "base64").length < 32
  )
    throw new ApiConfigError("LEVYRAIL_API_KEY_PEPPER must be at least 32 bytes, base64");
  const costCurrency = env.LEVYRAIL_COST_CURRENCY ?? "USD";
  if (!/^[A-Z]{3}$/.test(costCurrency))
    throw new ApiConfigError("LEVYRAIL_COST_CURRENCY must be a three-letter code");
  return {
    databaseUrl,
    apiKeyPepper,
    receiptIssuer: receiptIssuerOf(env),
    tokenKeys: tokenKeysOf(env),
    tokenTtlSeconds: integer(env, "LEVYRAIL_EXECUTION_TOKEN_TTL_SECONDS", 600, 1, 600),
    port: integer(env, "PORT", 8080, 0, 65535), // 0: the system picks a free port (tests)
    poolMax: integer(env, "LEVYRAIL_DB_POOL_MAX", 10, 1, 100),
    costCurrency,
    requestTimeoutMs: integer(env, "LEVYRAIL_REQUEST_TIMEOUT_MS", 10_000, 1_000, 60_000),
    maxInFlight: integer(env, "LEVYRAIL_MAX_IN_FLIGHT", 200, 10, 5_000),
    // At most the runtime roles' `transaction_timeout` (60 s): the database ends the setter there.
    // A wait below the roles' idle limit (15 s) is accepted: the setter then may not outlast an
    // idle holder and the person sends the request again (spec §5.1; issue #542 item 2).
    killSwitchWaitMs: integer(
      env,
      "LEVYRAIL_KILL_SWITCH_WAIT_MS",
      KILL_SWITCH_WAIT_MS,
      500,
      60_000,
    ),
  };
}

/** What the entry point prints when it stops: only messages that are fixed and secret-free. */
export function startupDiagnostic(e: unknown): string {
  if (
    e instanceof ApiConfigError ||
    e instanceof AuthConfigError ||
    e instanceof StartupError ||
    e instanceof RuntimeEnvError ||
    e instanceof RoleGuardError ||
    e instanceof ConnectConfigError ||
    // Its messages name the variable and the rule, never a value (connector-seal.ts; issue #870).
    e instanceof ConnectorKeyError ||
    // Fixed text naming LEVYRAIL_VERIFY_HASH_KEY and the rule, never a value (verification-ports.ts).
    e instanceof VerifyHashKeyError
  )
    return `${e.name}: ${e.message}`;
  return "api stopped: unexpected error (details withheld)";
}

/** The steps of `main()`, in order; the one that was running when it threw (issue #862). */
export type StartupStep = "config" | "pools" | "role gate" | "app" | "listener";
const failedStep = new WeakMap<object, StartupStep>();

/**
 * A second, fixed line for an error `startupDiagnostic` withholds: the step that failed and the
 * error's class name and SQLSTATE or Node `code`, never its message or any URL (issue #862). Class
 * and code are cut to a safe alphabet, so even an odd value prints as `error`/nothing.
 */
export function startupStepLine(
  e: unknown,
  step: StartupStep | undefined = typeof e === "object" && e !== null
    ? failedStep.get(e)
    : undefined,
): string | null {
  if (typeof e !== "object" || e === null) return null;
  if (step === undefined || !startupDiagnostic(e).includes("details withheld")) return null;
  const name = (e as { name?: unknown }).name;
  const code = (e as { code?: unknown }).code;
  const cls = typeof name === "string" && /^\w{1,64}$/.test(name) ? name : "error";
  const sub = typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? ` ${code}` : "";
  return `api stopped at step "${step}": ${cls}${sub}`;
}

/**
 * The bounded pool; every connection pins the session settings before it is handed out
 * (`createPinnedPool`, issues #374 and #572). An idle connection that fails (database restart, failover) emits `error` on
 * the pool; without a listener Node treats that as an uncaught exception, prints the client
 * object and exits. Here it is one fixed line and the pool replaces the connection.
 */
export function createPool(
  config: ApiConfig,
  log: (line: string) => void = (line) => {
    console.error(line);
  },
): pg.Pool {
  const pool = createPinnedPool({
    connectionString: config.databaseUrl,
    max: config.poolMax,
    // A request that waits for a connection longer than its budget has been answered already (the
    // budget does not cancel the handler); the wait ends there, so abandoned work cannot pile up
    // behind a stalled database (ADR-005 §16, review of L2-1).
    connectionTimeoutMillis: config.requestTimeoutMs,
    silentMs: silentMs(config),
    // The request budget only answers the client. These end the work in the database too, so a
    // request that ran out of time (a lock, a slow plan) gives its connection back.
    statement_timeout: config.requestTimeoutMs,
    lock_timeout: config.requestTimeoutMs,
    idle_in_transaction_session_timeout: idleInTransactionMs(config),
  });
  const report = (e: unknown) => {
    log(`database pool error: ${e instanceof Error ? e.name : "error"}`);
  };
  pool.on("error", report);
  keepClientErrorListener(pool, report);
  return pool;
}

/**
 * pg-pool takes its own `error` listener off a client that is checked out (every `withOrg` and
 * transaction holds one), and `pg` emits `error` on that client when the server ends the
 * connection: a restart, a failover, `pg_terminate_backend`, the idle-in-transaction limit. With no
 * listener left Node ends the whole process and every request in flight with it (F13-20; the
 * worker has had this since #237). The query's own rejection is what the request sees; the
 * listener only keeps the event from being thrown. A client that fails while idle is reported by
 * both listeners, two lines for one event.
 */
function keepClientErrorListener(pool: pg.Pool, report: (e: unknown) => void): void {
  pool.on("connect", (client) => {
    client.on("error", report);
  });
}

/**
 * The auth pool (ADR-005a): the sign-in functions are executable only by `levyrail_auth`. Outside
 * development it connects with its own login role (`DATABASE_URL_AUTH`). In development, where
 * one URL is used, every connection of this pool sets the role itself, as the tests do. Small:
 * sign-in is rare.
 */
export function createAuthPool(
  config: ApiConfig,
  // Only the pool settings: the pool needs none of the sign-up limits (ADR-005a).
  auth: Omit<
    SignInConfig,
    "signupsPerIpDay" | "signupsOpen" | "signInCodeEnabled" | "freeBudgetMicros"
  >,
  log: (line: string) => void = (line) => {
    console.error(line);
  },
): pg.Pool {
  const pool = createPinnedPool({
    connectionString: auth.authDatabaseUrl ?? config.databaseUrl,
    // Tells the sign-in connections from the tenant pool's in pg_stat_activity.
    application_name: "levyrail-api-auth",
    max: 3,
    // As the tenant pool's: the wait for a place, and a connection that no longer answers.
    connectionTimeoutMillis: config.requestTimeoutMs,
    silentMs: silentMs(config),
    statement_timeout: config.requestTimeoutMs,
    lock_timeout: config.requestTimeoutMs,
    idle_in_transaction_session_timeout: idleInTransactionMs(config),
    // Development only: one URL, the role is taken per connection before any query runs.
    ...(auth.authDatabaseUrl === null ? { options: "-c role=levyrail_auth" } : {}),
  });
  const report = (e: unknown) => {
    log(`auth database pool error: ${e instanceof Error ? e.name : "error"}`);
  };
  pool.on("error", report);
  keepClientErrorListener(pool, report);
  return pool;
}

/**
 * The sender of a running server. `loadAuthConfig` decided where each may run: `console` in
 * development, `fake` in development and staging, `outbox` never in production. `fake` drops the
 * message; `outbox` keeps it in this process for the end-to-end test (ADR-005 §8 item 1); `resend`
 * is the real provider, in any environment (§8 item 6): one POST per message, never sent again.
 */
export function emailSender(
  email: SignInConfig["email"],
  print: (line: string) => void = (line) => {
    console.log(line);
  },
): EmailSender {
  switch (email.provider) {
    case "outbox":
      return new OutboxEmailSender();
    case "console":
      return consoleEmailSender(print);
    case "fake":
      return { send: () => Promise.resolve() };
    case "resend":
      return resendEmailSender({ apiKey: email.apiKey, from: email.from });
  }
}

export interface RunningApi {
  readonly port: number;
  close(): Promise<void>;
}

/**
 * The key options the app is given: `live` keys (`lr_live_`) only when the process runs as
 * production, `lr_test_` everywhere else (install-spec; ADR-005 §2.9). Before this was named, `main()`
 * passed the pepper alone and production minted `lr_test_` keys.
 */
export function apiKeyOptions(
  runtimeEnv: string,
  pepper: string,
): { pepper: string; mode: "live" | "test" } {
  return { pepper, mode: runtimeEnv === "production" ? "live" : "test" };
}

/**
 * Process entry. Order: environment check and configuration, then the pool (which connects
 * lazily), then the port. Nothing is opened when the configuration is refused.
 */
/**
 * The webhook endpoints keep each secret in the vault, which LEVYRAIL_PII_KEK opens (ADR-028 §2.5):
 * without a usable key the routes are not registered (404) and nothing else changes. A key that is
 * set but not usable is said once; an unset one is silent, as for the other optional features.
 */
export function webhookDeps(
  db: Db,
  env: Record<string, string | undefined>,
): {
  webhooks?: ReturnType<typeof dbWebhookStore>;
  webhookDeliveries?: ReturnType<typeof dbWebhookStore>;
} {
  try {
    const store = dbWebhookStore(db, kekFromEnv(env));
    return { webhooks: store, webhookDeliveries: store };
  } catch (e) {
    if (!(e instanceof PiiKeyError)) throw e;
    if ((env.LEVYRAIL_PII_KEK ?? "") !== "") {
      console.error("api webhook endpoints: off (LEVYRAIL_PII_KEK is not usable)");
    }
    return {};
  }
}

export async function main(
  env: Env = process.env,
  // The end of the process after a late refusal of the database login (spec LEV-005 §1.3).
  options: { exit: (code: number) => void } = { exit: (code) => process.exit(code) },
): Promise<RunningApi> {
  const progress: { step: StartupStep } = { step: "config" };
  try {
    return await startApi(env, options, progress);
  } catch (e) {
    if (typeof e === "object" && e !== null) failedStep.set(e, progress.step);
    throw e;
  }
}

async function startApi(
  env: Env,
  options: { exit: (code: number) => void },
  progress: { step: StartupStep },
): Promise<RunningApi> {
  const config = loadApiConfig(env);
  // All sign-in settings are checked before anything is opened (ADR-005 §2.13).
  const runtimeEnv = checkApiStartup(env).env;
  const auth = loadAuthConfig(env, runtimeEnv, config.databaseUrl);
  // The Slack webhook (F2 spec §6): its signing secret, never equal to another key.
  const slackSigningSecret = slackSigningSecretOf(env, slackOtherSecretsOf(env));
  // ADR-032 §3.5: a set but unusable key refuses start-up here, before anything is opened; unset,
  // nothing hashes `expected` and the verify-only route (a later PR) answers 503.
  const verifyHashKey = verifyHashKeyFromEnv(env);
  // The connect buttons (ADR-011 §2.5, §2.7): checked before anything is opened, as sign-in's.
  const connectClients = connectClientsFromEnv(env);
  // The WooCommerce connect (spec §5): off until the live-store run is recorded; checked here too.
  const woocommerceConnect = woocommerceConnectEnabled(env);
  // The Mailchimp connect (spec §6.6g): off until a real key is connected on a test account (runbook).
  const mailchimpConnect = mailchimpConnectEnabled(env);
  // VAT information (ADR-012 §6): off unless it is switched on by hand.
  const vatInfo = vatInfoEnabled(env);
  // The Slack app (api-spec §4.15), by the same rule: half a pair stops the start-up here.
  const slackClient = slackClientFromEnv(env);
  // The pair set but the install routes absent (no sign-in, or in app.ts no connector key): one
  // fixed line, so a deploy does not find them silently missing. Never a value.
  const slackOff = slackInstallOffNotice({
    client: slackClient,
    signIn: auth.signIn !== null,
    connectorKey: slackClient !== null && auth.signIn !== null && connectorKeyFromEnv(env) !== null,
  });
  if (slackOff !== null) console.error(slackOff);
  // The WooCommerce switch is on but a store cannot connect: one fixed line, never a value.
  if (woocommerceConnect && (auth.signIn === null || connectorKeyFromEnv(env) === null))
    console.error(
      auth.signIn === null
        ? "woocommerce connect off: sign-in is off"
        : "woocommerce connect off: no connector key",
    );
  // The Mailchimp switch is on but a connect cannot work: one fixed line, never a value.
  if (mailchimpConnect && (auth.signIn === null || connectorKeyFromEnv(env) === null))
    console.error(
      auth.signIn === null
        ? "mailchimp connect off: sign-in is off"
        : "mailchimp connect: no connector key, a connect will answer 503",
    );
  progress.step = "pools";
  const pool = createPool(config);
  const signIn = auth.signIn;
  const authPool = signIn === null ? null : createAuthPool(config, signIn);
  const logger = {
    info: (message: string) => {
      console.log(message);
    },
    // Never the error itself: it may carry a connection string or a row.
    error: (message: string, e?: unknown) => {
      console.error(`${message}: ${e instanceof Error ? e.name : "error"}`);
    },
  };
  // The published anchor addresses (ADR-023 §5.4). Unset: the route answers 503 and nothing is said.
  // Set and refused: the route answers 503 too, and one line names the reason, never a value; the
  // API still starts, since signing and anchoring do not depend on this document.
  const anchorRaw = env.LEVYRAIL_ANCHOR_ADDRESSES;
  const anchorAddresses =
    anchorRaw === undefined || anchorRaw === ""
      ? undefined
      : config.receiptIssuer === null
        ? ({ ok: false, reason: "no_issuer" } as const)
        : parseAnchorAddresses(anchorRaw, config.receiptIssuer, runtimeEnv);
  if (anchorAddresses !== undefined && !anchorAddresses.ok)
    console.error(
      `LEVYRAIL_ANCHOR_ADDRESSES refused (${anchorAddresses.reason}): the anchor addresses route answers 503`,
    );
  // Outside development the login must be the runtime login, not the owner's (issue #514, spec
  // LEV-005 §1.3): checked before the app and the port exist. The auth pool shares the login of
  // the app pool unless it has a URL of its own. A check that cannot run leaves /v1 and /public
  // closed (the gate) and is retried; a late refusal ends the process.
  let roleGate: RoleGate | null = null;
  // Until the server is up, a late refusal has only the pools to close; `close` replaces this.
  let shutdown: () => Promise<void> = async () => {
    roleGate?.stop();
    await Promise.all([pool.end(), authPool?.end()]);
  };
  progress.step = "role gate";
  if (runtimeEnv !== "development") {
    try {
      roleGate = await startRoleGate(
        authPool !== null && signIn?.authDatabaseUrl != null ? [pool, authPool] : [pool],
        {
          log: (line) => {
            console.error(line);
          },
          onRefused: () => {
            // Bounded: a close that stalls must not keep a refused process alive.
            const wait = new Promise<void>((resolve) => setTimeout(resolve, 10_000).unref());
            void Promise.race([shutdown().catch(() => undefined), wait]).finally(() => {
              options.exit(1);
            });
          },
        },
      );
    } catch (e) {
      await Promise.all([pool.end(), authPool?.end()]);
      throw e;
    }
  }
  progress.step = "app";
  const db = drizzle(pool, { schema }) as unknown as Db;
  // One outbox per process: the sign-in route sends into it and the end-to-end route reads it.
  const outbox = signIn?.email.provider === "outbox" ? new OutboxEmailSender() : null;
  const e2eOutbox =
    outbox !== null && signIn?.email.provider === "outbox"
      ? { outbox, secret: signIn.email.e2eSecret }
      : null;
  // One sender for the sign-in message and the address check of the notification settings.
  const mailSender = signIn === null ? null : (outbox ?? emailSender(signIn.email));
  // The sign-in pool as a Db, shared by the sign-in routes and the client routes (switch, add).
  const authDb = authPool === null ? null : (drizzle(authPool, { schema }) as unknown as Db);
  const webhooks = webhookDeps(db, env);
  // The owner's page of totals (ADR-005 §18): three values, all right, or nobody.
  const owner = ownerFromEnv(env, (line) => {
    console.error(line);
  });
  // ADR-038: switched on without a configured human check, the routes answer 503: say why, once.
  const publicCheckNote = publicCheckStartupNote(env, auth);
  if (publicCheckNote !== null) console.error(publicCheckNote);
  const app = createApp({
    db,
    apiKey: apiKeyOptions(runtimeEnv, config.apiKeyPepper),
    runtimeEnv,
    costCurrency: config.costCurrency,
    timeoutMs: config.requestTimeoutMs,
    maxInFlight: config.maxInFlight,
    killSwitchWaitMs: config.killSwitchWaitMs,
    ...(config.tokenKeys === null ? {} : { tokenKeys: config.tokenKeys }),
    tokenTtlSeconds: config.tokenTtlSeconds,
    ...(config.receiptIssuer === null ? {} : { receiptIssuer: config.receiptIssuer }),
    ...(anchorAddresses === undefined ? {} : { anchorAddresses }),
    logger,
    ...(verifyHashKey === undefined ? {} : { verifyHashKey }),
    rateLimit: {
      ipHashKey: auth.ipHashKey,
      trustedProxyHops: auth.trustedProxyHops,
      clientAddress: auth.clientAddress,
      ipPerMinute: auth.limits.ipPerMinute,
      publicIpPerMinute: auth.limits.publicIpPerMinute,
      keyPerMinute: auth.limits.keyPerMinute,
      logger,
    },
    ...(roleGate === null ? {} : { roleGate: () => roleGate.open() }),
    session: { sessionSecret: auth.sessionSecret },
    vatInfo,
    ...(owner === undefined ? {} : { owner }),
    ...(auth.chatCodeKey === null ? {} : { chat: { codeKey: auth.chatCodeKey } }),
    // The login providers (ADR-011 §2.7) work through the sign-in routes: without them, none.
    ...(auth.oauth === null || signIn === null ? {} : { oauthLogin: auth.oauth }),
    // The connect buttons (ADR-011 §2.5) end on the dashboard's connectors page: without sign-in
    // settings (its origin) or a provider that is on, the two routes are not there.
    ...(signIn === null || Object.keys(connectClients).length === 0
      ? {}
      : {
          connectOAuth: {
            providers: connectClients,
            flows: dbConnectFlowStore(db),
            fetch: boundedConnectFetch,
            appOrigin: signIn.appOrigin,
          },
        }),
    // The WooCommerce connect ends on the same connectors page: without sign-in settings (its origin)
    // or with the switch off, the three routes are not there.
    ...(signIn === null || !woocommerceConnect
      ? {}
      : {
          woocommerceConnect: {
            store: dbWoocommerceConnectStore(db),
            appOrigin: signIn.appOrigin,
          },
        }),
    // The Mailchimp connect: one route, a session and the sealing key's own answers. Nothing here sets
    // the account read's network: it keeps its production defaults.
    ...(signIn === null || !mailchimpConnect ? {} : { mailchimpConnect: {} }),
    // The Slack installation (spec §4.15) ends on the dashboard's settings page: without sign-in
    // settings or the Slack app (or, in app.ts, the connector key) the four routes are not there.
    ...(signIn === null || slackClient === null
      ? {}
      : {
          slackInstall: {
            client: slackClient,
            store: dbSlackInstallStore(db),
            fetch: boundedConnectFetch,
            appOrigin: signIn.appOrigin,
            // The connector key is the app's (spec §4.15); AAD slack-installation:<org>:<id>:<team>.
            seal: sealSlackInstallationSecret,
          },
        }),
    // The Telegram webhook (F2 spec §6): the secret Telegram sends back; the route also needs `chat`.
    ...(auth.telegramWebhookSecret === null
      ? {}
      : { telegram: { webhookSecret: auth.telegramWebhookSecret } }),
    ...(slackSigningSecret === null ? {} : { slack: { signingSecret: slackSigningSecret } }),
    // The address check of the notification settings (F2 spec §4.15) mails through the sender of
    // the sign-in message and opens the dashboard at its origin; without sign-in settings the
    // routes are not registered.
    ...(mailSender === null || signIn === null
      ? {}
      : { emailChecks: { emailSender: mailSender, appOrigin: signIn.appOrigin } }),
    // The code mail of the client org's confirmation address (ADR-034 §3.2): the same sender; without
    // one the `PUT` answers 503.
    ...(mailSender === null ? {} : { confirmationEmail: { emailSender: mailSender } }),
    ...(e2eOutbox === null ? {} : { e2eOutbox }),
    ...(auth.clientAddressDiag === null ? {} : { clientAddressDiag: auth.clientAddressDiag }),
    // The report branding (F3 §3, api-spec §4.12a): two session routes over migration 0079.
    branding: dbBrandingStore(db),
    // The audit export (ADR-027 §2.7, api-spec §4.12b): one month as a CSV file for an admin.
    reportExport: dbReportExportStore(db),
    ...webhooks,
    maxLiveKeys: auth.limits.maxLiveKeys,
    // The client routes (ADR-005 §12, migration 0089): only with the sign-in pool (they replace sessions).
    ...(authDb === null ? {} : { clients: dbClientsStore(db, authDb) }),
    maxClients: auth.limits.maxClients,
    clientsPerHour: auth.limits.clientsPerHour,
    dailyActionLimit: auth.limits.freeDailyActions,
    dailyVerificationLimit: auth.limits.freeDailyVerifications,
    sandboxBudgetLimitMicros: auth.limits.sandboxBudgetMicros,
    // ADR-022 §4: the reservation route; without a configured human check it answers 503.
    planReservations: {
      db,
      humanCheck:
        auth.reservations === null
          ? null
          : auth.reservations.humanCheck.kind === "fake"
            ? fakeHumanCheck()
            : turnstileHumanCheck({
                secret: auth.reservations.humanCheck.secret,
                hostname: auth.reservations.humanCheck.hostname,
                action: RESERVATION_HUMAN_CHECK_ACTION,
              }),
      appOrigin: auth.reservations?.appOrigin ?? null,
      ipHashKey: auth.ipHashKey,
      trustedProxyHops: auth.trustedProxyHops,
      clientAddress: auth.clientAddress,
      logger,
    },
    // ADR-038: the check of a public page without an account. Only the exact value `on` turns asking
    // on; unset or anything else is off. Without a configured human check it answers 503.
    publicChecks: {
      db,
      enabled: env.LEVYRAIL_PUBLIC_CHECK === "on",
      humanCheck:
        auth.publicCheck === null
          ? null
          : auth.publicCheck.humanCheck.kind === "fake"
            ? fakeHumanCheck()
            : turnstileHumanCheck({
                secret: auth.publicCheck.humanCheck.secret,
                hostname: auth.publicCheck.humanCheck.hostname,
                action: PUBLIC_CHECK_HUMAN_CHECK_ACTION,
              }),
      appOrigin: auth.publicCheckOrigin,
      ipHashKey: auth.ipHashKey,
      trustedProxyHops: auth.trustedProxyHops,
      clientAddress: auth.clientAddress,
      logger,
    },
    auth:
      signIn === null || authDb === null || mailSender === null
        ? { disabled: true }
        : {
            authDb,
            limitDb: db,
            humanCheck:
              signIn.humanCheck.kind === "fake"
                ? fakeHumanCheck()
                : turnstileHumanCheck({
                    secret: signIn.humanCheck.secret,
                    hostname: signIn.humanCheck.hostname,
                  }),
            emailSender: mailSender,
            ipHashKey: auth.ipHashKey,
            appOrigin: signIn.appOrigin,
            trustedProxyHops: auth.trustedProxyHops,
            clientAddress: auth.clientAddress,
            magicLinkIpPerHour: auth.limits.magicLinkIpPerHour,
            verify: {
              signupsPerIpDay: signIn.signupsPerIpDay,
              signupsOpen: signIn.signupsOpen,
              signInCode: signIn.signInCodeEnabled,
              freeBudgetMicros: signIn.freeBudgetMicros,
              verifyIpPerHour: auth.limits.verifyIpPerHour,
            },
            logger,
          },
  });
  progress.step = "listener";
  const server = serve({ fetch: app.fetch, port: config.port });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  }).catch(async (e: unknown) => {
    roleGate?.stop();
    await Promise.all([pool.end(), authPool?.end()]);
    throw e;
  });
  // Later errors too (an accept that fails for want of a file descriptor): said, never the end of the process.
  server.on("error", serverErrorLog(logger));
  const address = server.address();
  const close = async () => {
    roleGate?.stop();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    await Promise.all([pool.end(), authPool?.end()]);
  };
  shutdown = close;
  return {
    port: typeof address === "object" && address !== null ? address.port : config.port,
    close,
  };
}

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  main()
    .then((api) => {
      const stop = () => {
        api.close().then(
          () => process.exit(0),
          () => {
            console.error("api stopped: shutdown error (details withheld)");
            process.exit(1);
          },
        );
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    })
    .catch((e: unknown) => {
      console.error(startupDiagnostic(e));
      const where = startupStepLine(e);
      if (where !== null) console.error(where);
      process.exit(1);
    });
}

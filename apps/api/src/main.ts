import { serve } from "@hono/node-server";
import { RuntimeEnvError } from "@levyrail/contracts";
import type { Db } from "@levyrail/db";
import * as schema from "@levyrail/db";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { createApp } from "./app.js";
import { AuthConfigError, type SignInConfig, loadAuthConfig } from "./auth/config.js";
import { type EmailSender, OutboxEmailSender, consoleEmailSender } from "./auth/email-sender.js";
import { fakeHumanCheck, turnstileHumanCheck } from "./auth/human-check.js";
import { type RoleGate, RoleGuardError, startRoleGate } from "./role-guard.js";
import { StartupError, checkApiStartup } from "./startup.js";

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
}

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (!/^[0-9]{1,6}$/.test(raw)) throw new ApiConfigError(`${name} must be an integer`);
  const n = Number(raw);
  if (n < min || n > max)
    throw new ApiConfigError(`${name} must be between ${String(min)} and ${String(max)}`);
  return n;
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
    port: integer(env, "PORT", 8080, 0, 65535), // 0: the system picks a free port (tests)
    poolMax: integer(env, "LEVYRAIL_DB_POOL_MAX", 10, 1, 100),
    costCurrency,
    requestTimeoutMs: integer(env, "LEVYRAIL_REQUEST_TIMEOUT_MS", 10_000, 1_000, 60_000),
  };
}

/** What the entry point prints when it stops: only messages that are fixed and secret-free. */
export function startupDiagnostic(e: unknown): string {
  if (
    e instanceof ApiConfigError ||
    e instanceof AuthConfigError ||
    e instanceof StartupError ||
    e instanceof RuntimeEnvError ||
    e instanceof RoleGuardError
  )
    return `${e.name}: ${e.message}`;
  return "api stopped: unexpected error (details withheld)";
}

/**
 * Session settings every pool pins (issue #374). node-postgres reads a `timestamptz` correctly
 * only from ISO text, and `TimeZone` changes the text of every `::text` of a time. A database or
 * role that sets something else (`ALTER DATABASE … SET`, another provider's default) must not
 * make the API answer 500, so each new connection sets these itself. Done by the pool's own
 * `onConnect`, which the pool waits for before it hands the connection to the first caller (issue
 * #572: a query left running there overlaps the caller's, which node-postgres 9 removes). Not a
 * start-up option: a connection pooler in front of the database may refuse unknown start-up
 * parameters, and a URL's own `options` would win over ours. A failure fails that connection and
 * reaches the caller; it is never an unhandled rejection.
 */
const pinConnection = async (client: pg.ClientBase): Promise<void> => {
  await client.query("set DateStyle = 'ISO, MDY'; set TimeZone = 'UTC'");
};
// pg-pool awaits what `onConnect` returns; the typings still say `void`.
const pinSession = { onConnect: pinConnection as unknown as (client: pg.ClientBase) => void };

/**
 * The bounded pool. An idle connection that fails (database restart, failover) emits `error` on
 * the pool; without a listener Node treats that as an uncaught exception, prints the client
 * object and exits. Here it is one fixed line and the pool replaces the connection.
 */
export function createPool(
  config: ApiConfig,
  log: (line: string) => void = (line) => {
    console.error(line);
  },
): pg.Pool {
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.poolMax,
    // The request budget only answers the client. These end the work in the database too, so a
    // request that ran out of time (a lock, a slow plan) gives its connection back.
    statement_timeout: config.requestTimeoutMs,
    lock_timeout: config.requestTimeoutMs,
    idle_in_transaction_session_timeout: 2 * config.requestTimeoutMs,
    ...pinSession,
  });
  pool.on("error", (e: unknown) => {
    log(`database pool error: ${e instanceof Error ? e.name : "error"}`);
  });
  return pool;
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
  auth: Omit<SignInConfig, "signupsPerIpDay" | "freeBudgetMicros">,
  log: (line: string) => void = (line) => {
    console.error(line);
  },
): pg.Pool {
  const pool = new pg.Pool({
    connectionString: auth.authDatabaseUrl ?? config.databaseUrl,
    // Tells the sign-in connections from the tenant pool's in pg_stat_activity.
    application_name: "levyrail-api-auth",
    max: 3,
    statement_timeout: config.requestTimeoutMs,
    lock_timeout: config.requestTimeoutMs,
    idle_in_transaction_session_timeout: 2 * config.requestTimeoutMs,
    // Development only: one URL, the role is taken per connection before any query runs.
    ...(auth.authDatabaseUrl === null ? { options: "-c role=levyrail_auth" } : {}),
    ...pinSession,
  });
  pool.on("error", (e: unknown) => {
    log(`auth database pool error: ${e instanceof Error ? e.name : "error"}`);
  });
  return pool;
}

/**
 * The sender of a running server. `loadAuthConfig` decided where each may run: `console` in
 * development, `fake` in development and staging, `outbox` never in production. `fake` drops the
 * message; `outbox` keeps it in this process for the end-to-end test (ADR-005 §8 item 1).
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
  }
}

export interface RunningApi {
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Process entry. Order: environment check and configuration, then the pool (which connects
 * lazily), then the port. Nothing is opened when the configuration is refused.
 */
export async function main(
  env: Env = process.env,
  // The end of the process after a late refusal of the database login (spec LEV-005 §1.3).
  options: { exit: (code: number) => void } = { exit: (code) => process.exit(code) },
): Promise<RunningApi> {
  const config = loadApiConfig(env);
  // All sign-in settings are checked before anything is opened (ADR-005 §2.13).
  const runtimeEnv = checkApiStartup(env).env;
  const auth = loadAuthConfig(env, runtimeEnv, config.databaseUrl);
  const pool = createPool(config);
  const signIn = auth.signIn;
  const authPool = signIn === null ? null : createAuthPool(config, signIn);
  const logger = {
    // Never the error itself: it may carry a connection string or a row.
    error: (message: string, e?: unknown) => {
      console.error(`${message}: ${e instanceof Error ? e.name : "error"}`);
    },
  };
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
  const db = drizzle(pool, { schema }) as unknown as Db;
  // One outbox per process: the sign-in route sends into it and the end-to-end route reads it.
  const outbox = signIn?.email.provider === "outbox" ? new OutboxEmailSender() : null;
  const e2eOutbox =
    outbox !== null && signIn?.email.provider === "outbox"
      ? { outbox, secret: signIn.email.e2eSecret }
      : null;
  const app = createApp({
    db,
    apiKey: { pepper: config.apiKeyPepper },
    costCurrency: config.costCurrency,
    timeoutMs: config.requestTimeoutMs,
    logger,
    rateLimit: {
      ipHashKey: auth.ipHashKey,
      trustedProxyHops: auth.trustedProxyHops,
      ipPerMinute: auth.limits.ipPerMinute,
      publicIpPerMinute: auth.limits.publicIpPerMinute,
      keyPerMinute: auth.limits.keyPerMinute,
      logger,
    },
    ...(roleGate === null ? {} : { roleGate: () => roleGate.open() }),
    session: { sessionSecret: auth.sessionSecret },
    ...(e2eOutbox === null ? {} : { e2eOutbox }),
    maxLiveKeys: auth.limits.maxLiveKeys,
    auth:
      signIn === null || authPool === null
        ? { disabled: true }
        : {
            authDb: drizzle(authPool, { schema }) as unknown as Db,
            limitDb: db,
            humanCheck:
              signIn.humanCheck.kind === "fake"
                ? fakeHumanCheck()
                : turnstileHumanCheck({
                    secret: signIn.humanCheck.secret,
                    hostname: signIn.humanCheck.hostname,
                  }),
            emailSender: outbox ?? emailSender(signIn.email),
            ipHashKey: auth.ipHashKey,
            appOrigin: signIn.appOrigin,
            trustedProxyHops: auth.trustedProxyHops,
            magicLinkIpPerHour: auth.limits.magicLinkIpPerHour,
            verify: {
              signupsPerIpDay: signIn.signupsPerIpDay,
              freeBudgetMicros: signIn.freeBudgetMicros,
              verifyIpPerHour: auth.limits.verifyIpPerHour,
            },
            logger,
          },
  });
  const server = serve({ fetch: app.fetch, port: config.port });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  }).catch(async (e: unknown) => {
    roleGate?.stop();
    await Promise.all([pool.end(), authPool?.end()]);
    throw e;
  });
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
      process.exit(1);
    });
}

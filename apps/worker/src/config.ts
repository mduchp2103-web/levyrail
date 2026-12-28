import { hostname } from "node:os";
import { type RuntimeEnv, checkRuntimeEnv } from "@levyrail/contracts";

/**
 * Worker configuration, from environment variables only (CLAUDE.md rule 16), with the startup
 * refusals of ADR-001c §4 (shared with the API) and the lease rule of the LEV-003 spec §1.
 */
export interface WorkerConfig {
  readonly env: RuntimeEnv;
  readonly leaseSeconds: number;
  readonly pollMs: number;
  readonly batch: number;
  /**
   * L2-3: how many orgs' jobs of a claimed batch run at once (`LEVYRAIL_WORKER_CONCURRENCY`,
   * default 1, at most 16 and below `poolMax`, which keeps a connection for the loop's passes).
   */
  readonly concurrency: number;
  /** The most connections the worker's pool opens (`LEVYRAIL_DB_POOL_MAX`, 2–100, default 10). */
  readonly poolMax: number;
  readonly cmsTimeoutMs: number;
  /** The longest single CMS or public-page request the worker can make: max(timeout, adapter). */
  readonly cmsDeadlineMs: number;
  /** Exact host names allowed to resolve to private/loopback addresses (development only). */
  readonly devPrivateHosts: readonly string[];
  /** This process and its release, written to `worker_heartbeats` (LEV-005 §1.6). */
  readonly heartbeat: { readonly workerId: string; readonly releaseSha: string };
  /**
   * The sender of chat deliveries (F2 spec §3, §5). `null`: no bot token is set, the sender still
   * runs and every Telegram delivery ends `channel_not_available`. The token is a secret: this
   * object is never printed.
   */
  readonly chatSender: { readonly telegramBotToken: string; readonly appOrigin: string } | null;
  /**
   * The sender of the weekly report e-mail (ADR-027 §2.5). `null`: `LEVYRAIL_EMAIL_PROVIDER` is not
   * `resend`, the sender has no provider, and a weekly row ends `channel_not_available`. The key
   * is a secret: this object is never printed.
   */
  readonly emailSender: {
    readonly apiKey: string;
    readonly from: string;
    readonly appOrigin: string;
  } | null;
  /**
   * `LEVYRAIL_APP_ORIGIN` as the worker's own setting (ADR-028 §2.3): the dashboard address the
   * `receipt_url` of a webhook is built from, as set (not judged here). `null` when it is not set.
   * Without an `https://host` value the whole webhook sender is off (`webhookSendSettings` in
   * main.ts, said once at start-up): the rows of every event are still stored, and every delivery
   * waits until the worker starts with a usable address.
   */
  readonly appOrigin: string | null;
}

/** The format BotFather issues: the bot's numeric id, a colon, 30 to 64 URL-safe characters. */
const TELEGRAM_BOT_TOKEN = /^[0-9]{5,20}:[A-Za-z0-9_-]{30,64}$/;
/** `https://host[:port]`, lower case, no path, no trailing slash, no credentials. */
const APP_ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/;

/**
 * - `LEVYRAIL_TELEGRAM_BOT_TOKEN` unset or empty: the sender has no bot, and nothing else is read.
 * - Set: it must have BotFather's format, and `LEVYRAIL_APP_ORIGIN` (the dashboard the message
 *   links to) is then required. A message whose link is wrong is worse than no message, so a bad
 *   origin refuses start-up instead of failing every delivery.
 * No message here ever holds the token's value.
 */
function chatSender(env: Record<string, string | undefined>): WorkerConfig["chatSender"] {
  const token = env.LEVYRAIL_TELEGRAM_BOT_TOKEN ?? "";
  if (token === "") return null;
  if (!TELEGRAM_BOT_TOKEN.test(token))
    throw new ConfigError(
      "LEVYRAIL_TELEGRAM_BOT_TOKEN must be a bot token as BotFather issues it (<bot id>:<secret>)",
    );
  const appOrigin = env.LEVYRAIL_APP_ORIGIN ?? "";
  if (!APP_ORIGIN.test(appOrigin))
    throw new ConfigError(
      "LEVYRAIL_APP_ORIGIN is required with LEVYRAIL_TELEGRAM_BOT_TOKEN: https://<host>, no path and no trailing slash",
    );
  return { telegramBotToken: token, appOrigin };
}

const ADDRESS = "[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,200}\\.[A-Za-z]{2,24}";
const EMAIL_FROM = new RegExp(`^(?:${ADDRESS}|[A-Za-z0-9][A-Za-z0-9 ._-]{0,62} <${ADDRESS}>)$`);

/**
 * - `LEVYRAIL_EMAIL_PROVIDER` unset, `outbox`, `fake` or `console`: no sender. Another value, or a
 *   `LEVYRAIL_RESEND_API_KEY` or `LEVYRAIL_EMAIL_FROM` set without `resend`, refuses start-up (the
 *   sign-in sender of the API has its own modes; the names, never the values, are in the message).
 * - `resend`: `LEVYRAIL_RESEND_API_KEY` (16 to 256 visible ASCII characters, no spaces),
 *   `LEVYRAIL_EMAIL_FROM` and `LEVYRAIL_APP_ORIGIN` (the dashboard the message links to) are all
 *   required, and a missing or wrong one refuses start-up: a mail whose link or sender is wrong is
 *   worse than none. No message here holds the key's value.
 */
function emailSender(env: Record<string, string | undefined>): WorkerConfig["emailSender"] {
  const provider = env.LEVYRAIL_EMAIL_PROVIDER ?? "";
  if (provider !== "resend") {
    // The API process refuses an unknown provider; so does the worker, and a key or sender that is
    // set while the provider is not `resend` is a setup that would silently send nothing.
    if (!["", "outbox", "fake", "console"].includes(provider))
      throw new ConfigError(
        "LEVYRAIL_EMAIL_PROVIDER must be unset, outbox, fake, console or resend",
      );
    for (const name of ["LEVYRAIL_RESEND_API_KEY", "LEVYRAIL_EMAIL_FROM"])
      if ((env[name] ?? "") !== "")
        throw new ConfigError(`${name} is set but LEVYRAIL_EMAIL_PROVIDER is not resend`);
    return null;
  }
  const apiKey = env.LEVYRAIL_RESEND_API_KEY ?? "";
  if (!/^[\x21-\x7e]{16,256}$/.test(apiKey))
    throw new ConfigError(
      "LEVYRAIL_RESEND_API_KEY must be set with LEVYRAIL_EMAIL_PROVIDER=resend: 16 to 256 visible ASCII characters, no spaces",
    );
  const from = env.LEVYRAIL_EMAIL_FROM ?? "";
  if (from.length > 200 || !EMAIL_FROM.test(from))
    throw new ConfigError(
      "LEVYRAIL_EMAIL_FROM must be set with LEVYRAIL_EMAIL_PROVIDER=resend: login@mail.example.com or Name <login@mail.example.com>",
    );
  const appOrigin = env.LEVYRAIL_APP_ORIGIN ?? "";
  if (!APP_ORIGIN.test(appOrigin))
    throw new ConfigError(
      "LEVYRAIL_APP_ORIGIN is required with LEVYRAIL_EMAIL_PROVIDER=resend: https://<host>, no path and no trailing slash",
    );
  return { apiKey, from, appOrigin };
}

/**
 * `LEVYRAIL_APP_ORIGIN` alone: unset or empty is `null`. The value is not judged here (a chat or
 * e-mail sender judges it where it needs it). The webhook sender is not started at all without an
 * `https://host` value (AC-B2, `webhookSendSettings` in main.ts): a wrong value stops every webhook
 * delivery, which waits, and nothing else.
 */
function appOrigin(env: Record<string, string | undefined>): string | null {
  const value = env.LEVYRAIL_APP_ORIGIN;
  return value === undefined || value === "" ? null : value;
}

const WORKER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RELEASE_SHA = /^(dev|[0-9a-f]{7,40})$/;

/**
 * - Release: `LEVYRAIL_RELEASE_SHA`, else `RENDER_GIT_COMMIT` (set by the host), else `dev`.
 * - Worker id: `LEVYRAIL_WORKER_ID`, else the host's instance id (`RENDER_INSTANCE_ID`), else
 *   host name and process id.
 * An empty variable counts as unset, as for the other worker settings. A value that is set must
 * have the format the database accepts, or start-up is refused. `dev` is not refused outside
 * development: the release is information for `/ready`, not a gate.
 */
function identity(env: Record<string, string | undefined>): WorkerConfig["heartbeat"] {
  const set = (name: string) => (env[name] ?? "") !== "";
  const shaName = set("LEVYRAIL_RELEASE_SHA")
    ? "LEVYRAIL_RELEASE_SHA"
    : set("RENDER_GIT_COMMIT")
      ? "RENDER_GIT_COMMIT"
      : null;
  const releaseSha = shaName === null ? "dev" : (env[shaName] ?? "");
  if (!RELEASE_SHA.test(releaseSha))
    throw new ConfigError(`${shaName ?? "release"} must be a git commit SHA (7 to 40 hex digits)`);
  if (set("LEVYRAIL_WORKER_ID")) {
    const given = env.LEVYRAIL_WORKER_ID ?? "";
    if (!WORKER_ID.test(given))
      throw new ConfigError(
        "LEVYRAIL_WORKER_ID must be 1 to 128 characters: letters, digits, dot, colon, underscore, hyphen",
      );
    return { workerId: given, releaseSha };
  }
  const instance = env.RENDER_INSTANCE_ID ?? "";
  const derived = `${hostname()
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(0, 100)}:${String(process.pid)}`;
  const workerId = WORKER_ID.test(instance)
    ? instance
    : WORKER_ID.test(derived)
      ? derived
      : `worker:${String(process.pid)}`;
  return { workerId, releaseSha };
}

/**
 * The WordPress adapter's own deadline per request (`packages/cms-wordpress/src/https.ts`, fixed
 * at 10 s; not configurable there). The lease check uses the longer of this and the configured
 * CMS timeout, so it compares the lease with the deadlines that actually run (Codex, #121).
 */
export const ADAPTER_DEADLINE_MS = 10_000;

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

function int(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^[1-9][0-9]*$/.test(raw)) throw new ConfigError(`${name} must be a positive integer`);
  return Number(raw);
}

/**
 * The same variable the API reads (deploy spec §10: the database's connection budget is the sum
 * of the declared maxima). At least 2: a heartbeat may be in flight while a job's transaction
 * holds a connection, and with one connection it would wait behind the job. The hourly sweep
 * of the sign-in tables can hold one more for up to 30 s; at 2 the heartbeat then waits behind
 * the job (its own bound still ends the wait), the claim and the jobs are unaffected.
 */
function poolMax(env: Record<string, string | undefined>): number {
  const n = int(env, "LEVYRAIL_DB_POOL_MAX", 10);
  if (n < 2 || n > 100) throw new ConfigError("LEVYRAIL_DB_POOL_MAX must be between 2 and 100");
  return n;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): WorkerConfig {
  let runtime;
  try {
    runtime = checkRuntimeEnv(env);
  } catch (e) {
    throw new ConfigError(e instanceof Error ? e.message : "invalid runtime environment");
  }
  const config: WorkerConfig = {
    env: runtime.env,
    leaseSeconds: int(env, "LEVYRAIL_WORKER_LEASE_SECONDS", 60),
    pollMs: int(env, "LEVYRAIL_WORKER_POLL_MS", 1000),
    batch: int(env, "LEVYRAIL_WORKER_BATCH", 10),
    concurrency: int(env, "LEVYRAIL_WORKER_CONCURRENCY", 1),
    poolMax: poolMax(env),
    cmsTimeoutMs: int(env, "LEVYRAIL_CMS_TIMEOUT_MS", 15_000),
    cmsDeadlineMs: 0,
    devPrivateHosts: runtime.devPrivateHosts,
    heartbeat: identity(env),
    chatSender: chatSender(env),
    emailSender: emailSender(env),
    appOrigin: appOrigin(env),
  };
  if (config.concurrency < 1 || config.concurrency > 16 || config.concurrency >= config.poolMax)
    throw new ConfigError(
      "LEVYRAIL_WORKER_CONCURRENCY must be between 1 and 16 and below LEVYRAIL_DB_POOL_MAX",
    );
  // The public-page check runs with the configured timeout; the adapter with its own deadline.
  // A dispatch makes two CMS calls (read, write) and a verify job two requests (read-back,
  // public page): three of the longest deadline leave room for both plus the database phases.
  const cmsDeadlineMs = Math.max(config.cmsTimeoutMs, ADAPTER_DEADLINE_MS);
  if (config.leaseSeconds * 1000 < 3 * cmsDeadlineMs)
    throw new ConfigError(
      `the lease must be at least three CMS timeouts long: 3 × max(LEVYRAIL_CMS_TIMEOUT_MS, the adapter's ${String(ADAPTER_DEADLINE_MS)} ms) = ${String(3 * cmsDeadlineMs)} ms`,
    );
  return { ...config, cmsDeadlineMs };
}

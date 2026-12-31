import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import {
  ConnectorKeyError,
  type Db,
  type Kek,
  RoleGuardError,
  type SendWebhook,
  connectorKeyFromEnv,
  isAppOrigin,
  createPinnedPool,
  kekFromEnv,
  stopFailingEndpoint,
} from "@levyrail/db";
import * as schema from "@levyrail/db";
import { type RuntimeEnv, RuntimeEnvError } from "@levyrail/contracts";
import { RATES } from "@levyrail/vat-info";
import { packBuilder } from "./evidence-pack-builder.js";
import { runEvidencePackSignPass } from "./evidence-pack-sign-job.js";
import { ConfigError, type WorkerConfig, loadConfig } from "./config.js";
import { SigningGate, readSigningConfig } from "./receipt-signing.js";
import {
  type CmsFactory,
  CredentialError,
  cmsForJob,
  sealedFirstSource,
  unsealedSiteResolver,
  siteCms,
} from "./credentials.js";
import { editPassLogged, telegramEditor } from "./chat-edit.js";
import { sendChatDeliveries, telegramSender } from "./chat-send.js";
import { anchorSetup } from "./anchor-config.js";
import { ANCHOR_PASS_EVERY_MS, anchorPassDeps, runAnchorPass } from "./anchor-pass.js";
import { sendConfirmationMails } from "./confirmation-mail.js";
import { type TsaSetup, tsaSetup } from "./anchor-tsa.js";
import { resendMailSender } from "./resend-mail.js";
import {
  type AnchorLoopSettings,
  type ChatSendSettings,
  type ConfirmationMailSettings,
  type EvidencePackSettings,
  type KillSwitchEventsSettings,
  type VerifyLoopSettings,
  type WeeklyQueueSettings,
  type WebhookSendSettings,
  runLoop,
} from "./loop.js";
import { storeKillSwitchEvents } from "./kill-switch-events.js";
import { queueWeeklyReports } from "./weekly-report.js";
import { sendWebhooks, webhookPoster } from "./webhook-send.js";
import { awaitRuntimeLogin, awaitWorkerRole, oneShot } from "./role-guard.js";
import { DiscordReadConfigError, discordReaderFromEnv } from "./verify/discord-read.js";
import { GoogleConnectClientError, googleConnectClientFromEnv } from "./verify/google-client.js";
import { TeamsReadConfigError, teamsReaderFromEnv } from "./verify/teams-read.js";
import { boundedViesClient } from "./vat.js";
import { stallLimitMs, watchdog } from "./watchdog.js";
import { wordPressFactory } from "./wordpress.js";
import { DEFAULT_REGISTRY, UNDO_SETTLE_MS } from "./run.js";
import { type VerifyDeps, connectorPortFor } from "./verify/run.js";
import { publicCheckOn, publicCheckPass } from "./verify/public-check-pass.js";
import { type VerifyPassDeps, runVerifyPass, verifyLeaseSeconds } from "./verify/verify-pass.js";

/**
 * What the entry point prints when it stops: the message only for error types whose messages are
 * fixed and secret-free (configuration, environment, credential reference); otherwise a fixed
 * line (Codex review of #106).
 */
export function startupDiagnostic(e: unknown): string {
  if (
    e instanceof ConfigError ||
    e instanceof RuntimeEnvError ||
    e instanceof CredentialError ||
    e instanceof RoleGuardError ||
    // Its messages name the variable and the rule, never a value (connector-seal.ts).
    e instanceof ConnectorKeyError ||
    e instanceof GoogleConnectClientError ||
    e instanceof DiscordReadConfigError ||
    e instanceof TeamsReadConfigError
  )
    return `${e.name}: ${e.message}`;
  return "worker stopped: unexpected error (details withheld)";
}

/** How long the pool waits for a new connection (and for a free one) before the query rejects. */
export const CONNECT_TIMEOUT_MS = 10_000;

/**
 * How long a connection in use may be silent before the worker ends it: over the 60 s after which the
 * database ends any transaction of this login (`transaction_timeout`, docs/lev-005/deploy-spec.md), and well
 * under the watchdog's five minutes, so one lost path costs a query and not the process: the connections that
 * waited in the pool meanwhile are closed by then (idle for 10 s).
 */
export const SILENT_CONNECTION_MS = 90_000;

/**
 * The worker's connection pool. Every connection pins DateStyle and TimeZone (issue #374): the
 * worker compares lease and expiry times it reads through node-postgres, which is right only
 * for ISO text, whatever the database or role was set to.
 */
export function createWorkerPool(
  url: string,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  max = 10,
  env?: RuntimeEnv,
  silentMs = SILENT_CONNECTION_MS,
): pg.Pool {
  // node-postgres lets the URL's own `options` replace the one below: the worker would then run
  // as the login (often a superuser in development) and nothing would say so. Refused instead.
  if (env === "development" && /[?&]options=/i.test(url))
    throw new ConfigError("DATABASE_URL must not set options in development (ADR-015 §2.4)");
  // Without a bound, a connect to a host that accepts and never answers (a failover half-way)
  // waits for ever: no claim, no heartbeat, no line in the log. With it the query that needed
  // the connection rejects, the loop says so and asks again one poll later (issue #237). The
  // bound covers the connect and the start-up handshake (and the wait for a free client);
  // `silentMs` covers a server or a path that answers the handshake and then stalls inside a query.
  const pool = createPinnedPool({
    connectionString: url,
    connectionTimeoutMillis: connectTimeoutMs,
    silentMs,
    max,
    // ADR-015 §2.4, development only: one URL for every process, so each connection takes the
    // worker's role before any query runs (as the API's auth pool does with levyrail_auth). A
    // login that may not take it fails to connect. Elsewhere the worker's own login already
    // starts in that role (`ALTER ROLE … SET role`).
    ...(env === "development" ? { options: "-c role=levyrail_worker" } : {}),
  });
  // An idle pooled connection that the server ends (restart, failover) emits 'error' on the
  // pool; with no listener Node ends the process and prints the client object (issue #237).
  // The next query opens a new connection. Only the error's class name is printed, never its
  // message or the client.
  const report = (e: unknown) => {
    console.error(`database pool error: ${e instanceof Error ? e.name : "error"}`);
  };
  pool.on("error", report);
  // The pool's own listener covers idle clients only: it is taken off a client that is checked
  // out (a transaction of `withOrg`), and pg emits 'error' on that client when the socket ends,
  // also after the running query was rejected. The query's rejection is what the job sees.
  // A client that fails while idle is reported by both listeners: two lines for one event.
  pool.on("connect", (client) => {
    client.on("error", report);
  });
  return pool;
}

/**
 * Process entry. Refuses to start on a bad environment (ADR-001c §4) before touching the
 * database. The CMS client of a site is the WordPress adapter with the credential its
 * `credential_ref` resolves to (LEV-003d); `cmsFactory` replaces it only in tests. The worker
 * runs dispatch, reconcile and verify jobs. Outside development it first tests its database
 * login (spec LEV-005 §1.3): a privileged login ends the process before any job is claimed,
 * and so does a login whose role in effect is not `levyrail_worker` (ADR-015 §2.4).
 */
export async function main(
  env: Record<string, string | undefined> = process.env,
  cmsFactory?: CmsFactory,
): Promise<void> {
  const config = loadConfig(env);
  const url = env.DATABASE_URL;
  if (url === undefined || url === "") throw new ConfigError("DATABASE_URL is required");
  const pool = createWorkerPool(url, CONNECT_TIMEOUT_MS, config.poolMax, config.env);
  const db = drizzle(pool, { schema }) as unknown as Db;
  const factory = cmsFactory ?? wordPressFactory(undefined, env);
  const connectorKey = connectorKeyFromEnv(env);
  // The process-wide client is what a job falls back to only when it has no `cmsFor`; the
  // entry point always gives one: the site's sealed row first; without a row, the
  // environment in development and nothing anywhere else (ADR-006 §2.2).
  const unsealed = unsealedSiteResolver(config.env, env);
  const cms = siteCms(unsealed, factory);
  const cmsFor = cmsForJob(sealedFirstSource(db, connectorKey, unsealed), factory);
  const publicCheck = publicCheckSettings(config, env);
  // Absent key: nothing is decrypted and a connector check ends `no_credential`.
  // Absent Google pair: a Search Console read ends `no_credential` too (ADR-011b §2.2).
  // Absent Discord pair: a Discord read ends `no_credential` (ADR-029 §2.1). One reader for
  // the process, shared by the action verifier and the verify-only pass, so that its per-org
  // budget is the process's; never a development port.
  const connector = {
    key: connectorKey,
    google: googleConnectClientFromEnv(env),
    discord: discordReaderFromEnv(env, publicCheck),
    // Absent Teams pair: a Teams read ends `no_credential` (ADR-030 §2.1).
    teams: teamsReaderFromEnv(env, publicCheck),
  };
  // Ends the process when the loop has stopped moving (F14-27); it counts from the first step.
  const dog = watchdog(stallLimitMs(config));
  const stop = new AbortController();
  const onSignal = () => {
    stop.abort();
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  try {
    // Before the first claim and the first heartbeat; stopped while waiting → nothing ran.
    if (!(await awaitRuntimeLogin(oneShot(url), config.env, stop.signal))) return;
    // ADR-015 §2.4: and only as the worker's role; the API's login records no verification.
    if (!(await awaitWorkerRole(oneShot(url), config.env, stop.signal))) return;
    await runLoop(
      {
        db,
        reader: cms,
        writer: cms,
        cmsFor,
        now: () => new Date(),
        publicCheck,
        connector,
        // Two of the longest deadlines (read + write, or read-back + public page) plus 5 s.
        jobBudgetMs: 2 * config.cmsDeadlineMs + 5_000 + UNDO_SETTLE_MS,
        // VAT information (ADR-012 §2.4): VIES at its fixed host, the table shipped in the package.
        vat: { vies: boundedViesClient({ env }), rates: RATES },
        // Receipt signing (ADR-018a §2.2): off until the key's row checks out; only the kid and
        // a reason code are ever logged.
        signing: {
          gate: new SigningGate(readSigningConfig(env, config.env), (l) => {
            console.error(l);
          }),
          log: (l) => {
            console.error(l);
          },
        },
      },
      // The sign-in tables are swept by this process (LEV-006 housekeeping spec §4).
      // and so are the anomaly rules, once a minute (LEV-019 spec §6).
      // and the chat deliveries are sent by it (F2 spec §5).
      {
        ...config,
        progress: dog.progress,
        housekeeping: {},
        anomaly: {},
        chat: chatSendSettings(config),
        // ...and so are the e-mails of a client's confirmation link (ADR-034 §3.2).
        ...optional("confirmationMail", confirmationMailSettings(config)),
        // ...and the evidence packs are built and signed by it (ADR-034 §4.2).
        ...optional("evidencePacks", evidencePackSettings(config, env)),
        // ...and so are the outbound webhooks (ADR-028 §2.5), once the process has the key that
        // opens the endpoints' signing secrets.
        ...optional("webhooks", webhookSendSettings(config, env)),
        // ...and so are the kill switch events (ADR-028 §2.2, amended 18/12): always on, because
        // the function writes only for orgs that listen, and it takes no kill switch lock.
        killSwitchEvents: killSwitchEventsSettings(),
        // ...and the weekly report is queued (ADR-027 §2.3) only when its e-mail can be sent.
        ...optional("weekly", weeklyQueueSettings(config)),
        ...anchorLoopSettings(env, undefined, anchorTimestampSetup(env)),
        // ...and the verify-only reads (ADR-032 §3.4): always on, because a job exists only once
        // the API stored a verification; each read uses the org's own pinned account.
        verify: verifyLoopSettings(db, publicCheck, connector, config.leaseSeconds),
        // ...and the checks of public pages (ADR-038): with the switch off it only ends what waits.
        publicChecks: publicCheckLane(env),
      },
      stop.signal,
    );
  } finally {
    dog.stop();
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    await pool.end();
  }
}

/** The checks of public pages (ADR-038 §2.7): off, unless the switch holds exactly `on`. */
export const publicCheckLane = (
  env: Readonly<Record<string, string | undefined>>,
): VerifyLoopSettings => ({
  run: publicCheckPass({
    on: publicCheckOn(env),
    log: (l) => {
      console.error(l);
    },
  }),
});

/** The verify-only pass (ADR-032 §3.4) over the process's connector readers and the registry. */
export function verifyLoopSettings(
  db: Db,
  publicCheck: VerifyDeps["publicCheck"],
  connector: NonNullable<VerifyDeps["connector"]>,
  workerLeaseSeconds: number,
): VerifyLoopSettings {
  const deps: VerifyPassDeps = {
    registry: DEFAULT_REGISTRY,
    leaseSeconds: verifyLeaseSeconds(workerLeaseSeconds),
    port: (orgId) => connectorPortFor({ db, publicCheck, connector }, orgId),
    log: (l) => {
      console.error(l);
    },
  };
  return { run: (d, stopped) => runVerifyPass(deps, d, stopped) };
}

/**
 * The timestamp authority (ADR-035 §3.2), from the environment only. Its note goes to the log once
 * at start (`anchor_tsa_off …` or `anchor_tsa_on`, never the URL or the credential); null when off,
 * and the build then enqueues no timestamp job.
 */
export function anchorTimestampSetup(
  env: Record<string, string | undefined>,
  log: (line: string) => void = (l) => {
    console.error(l);
  },
): TsaSetup | null {
  const { tsa, notes } = tsaSetup(env);
  for (const note of notes) log(note);
  return tsa;
}

/**
 * Anchoring (ADR-023), from the environment only. Its notes go to the log at start (never a key,
 * an address or a URL); with no chain configured the loop runs no anchor pass. The transport gets
 * no `ca`: production keeps the system's trust store (C4 on #1571).
 */
export function anchorLoopSettings(
  env: Record<string, string | undefined>,
  log: (line: string) => void = (l) => {
    console.error(l);
  },
  tsa: TsaSetup | null = null,
): { anchor?: AnchorLoopSettings } {
  const setup = anchorSetup(env);
  for (const note of setup.notes) log(note);
  const deps = anchorPassDeps(setup, log, undefined, tsa);
  if (deps === null) return {};
  return {
    anchor: {
      run: (db, stopped) => runAnchorPass(db, deps, stopped),
      everyMs: ANCHOR_PASS_EVERY_MS,
    },
  };
}

/**
 * The chat sender of this process. With no bot token it still runs: an approval prompt for a
 * Telegram chat then ends `channel_not_available` instead of waiting for a token that may be set
 * days later, when the action it asks about is long decided. The same holds for the edit of a
 * prompt whose action is decided (0103): it ends `channel_not_available`.
 */
export function chatSendSettings(
  config: Pick<WorkerConfig, "chatSender"> & Partial<Pick<WorkerConfig, "emailSender">>,
  fetchFn?: typeof fetch,
): ChatSendSettings {
  const c = config.chatSender;
  const m = config.emailSender ?? null;
  // Weekly report e-mails (ADR-027 §2.5): without a provider the row ends `channel_not_available`.
  const email =
    m === null
      ? undefined
      : resendMailSender({
          apiKey: m.apiKey,
          from: m.from,
          ...(fetchFn === undefined ? {} : { fetch: fetchFn }),
        });
  const telegram =
    c === null
      ? undefined
      : telegramSender(c.telegramBotToken, fetchFn === undefined ? {} : { fetch: fetchFn });
  const editor =
    c === null
      ? undefined
      : telegramEditor(c.telegramBotToken, fetchFn === undefined ? {} : { fetch: fetchFn });
  // Both come from LEVYRAIL_APP_ORIGIN (a config of the chat or the e-mail sender requires it).
  const dashboardOrigin = c?.appOrigin ?? m?.appOrigin ?? "";
  // The edits of decided prompts (0103) ride in the same single-flight pass, after the sends:
  // they never fail the pass and log their own counts.
  return {
    run: async (db, stopped) => {
      try {
        return await sendChatDeliveries({ db, telegram, email, dashboardOrigin, stopped });
      } finally {
        await editPassLogged({ db, telegram: editor });
      }
    },
  };
}

/**
 * The sender of the confirmation e-mails (ADR-034 §3.2). Without an e-mail sender nothing is claimed
 * (said once): a due e-mail waits, and its request expires if none is ever set.
 */
export function confirmationMailSettings(
  config: Partial<Pick<WorkerConfig, "emailSender">>,
  fetchFn?: typeof fetch,
): ConfirmationMailSettings | undefined {
  const m = config.emailSender ?? null;
  if (m === null) {
    console.error("worker confirmation mail: off (no e-mail sender is configured)");
    return undefined;
  }
  const email = resendMailSender({
    apiKey: m.apiKey,
    from: m.from,
    ...(fetchFn === undefined ? {} : { fetch: fetchFn }),
  });
  return {
    run: (db, stopped) => sendConfirmationMails({ db, email, appOrigin: m.appOrigin, stopped }),
  };
}

/** A pack is one receipt's: a few in one pass, each with time for a slow read and a long file table. */
const EVIDENCE_PACK_BATCH = 5;
const EVIDENCE_PACK_LEASE_SECONDS = 120;

/**
 * The evidence packs (ADR-034 §4.2). Without this deployment's issuer or its dashboard address no pack
 * can name its keys or its public page: nothing is claimed (said once), the jobs wait, and a download is
 * served unsigned. The currency is the API's setting, with its default: both write the same `receipt.json`.
 */
export function evidencePackSettings(
  config: Partial<Pick<WorkerConfig, "appOrigin">>,
  env: Record<string, string | undefined>,
): EvidencePackSettings | undefined {
  const issuer = env.LEVYRAIL_RECEIPT_ISSUER ?? "";
  const appOrigin = config.appOrigin ?? "";
  if (issuer === "" || !isAppOrigin(appOrigin)) {
    console.error("worker evidence packs: off (LEVYRAIL_RECEIPT_ISSUER or a valid LEVYRAIL_APP_ORIGIN is not set)"); // prettier-ignore
    return undefined;
  }
  const currency = env.LEVYRAIL_COST_CURRENCY ?? "USD";
  if (!/^[A-Z]{3}$/.test(currency))
    throw new ConfigError("LEVYRAIL_COST_CURRENCY must be a three-letter code");
  const builder = packBuilder({ issuer, currency, appOrigin });
  return {
    run: (deps, onError, stopped) =>
      runEvidencePackSignPass(deps, builder, EVIDENCE_PACK_LEASE_SECONDS, EVIDENCE_PACK_BATCH, onError, stopped), // prettier-ignore
  };
}

/**
 * The queueing of the weekly report e-mails (ADR-027 §2.3). A row queued with no way to send it
 * would end `failed/channel_not_available` days later, so without an e-mail sender nothing is
 * queued (said once); a destination then keeps waiting for the next Monday after a sender is set.
 */
export function weeklyQueueSettings(
  config: Partial<Pick<WorkerConfig, "emailSender">>,
): WeeklyQueueSettings | undefined {
  if (config.emailSender === undefined || config.emailSender === null) {
    console.error("worker weekly report: off (no e-mail sender is configured)");
    return undefined;
  }
  return { run: (db) => queueWeeklyReports(db) };
}

/** The writer of the `kill_switch.changed` events (ADR-028 §2.2, amended 18/12): always on. */
export function killSwitchEventsSettings(): KillSwitchEventsSettings {
  return { run: (db, stopped) => storeKillSwitchEvents(db, stopped) };
}

/** `{ key: value }`, or nothing when the value is absent (exactOptionalPropertyTypes). */
function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return value === undefined ? {} : ({ [key]: value } as { [P in K]?: V });
}

/**
 * The webhook sender of this process (ADR-028 §2.5). It needs LEVYRAIL_PII_KEK, which opens the
 * signing secret of an endpoint; without a usable key the sender is off, said once, and deliveries
 * wait (nothing is sent without a signature, and nothing is closed for a key that may be set later).
 */
export function webhookSendSettings(
  config: Pick<WorkerConfig, "devPrivateHosts"> & Partial<Pick<WorkerConfig, "appOrigin">>,
  env: Readonly<Record<string, string | undefined>>,
  post?: SendWebhook,
): WebhookSendSettings | undefined {
  let kek: Kek;
  try {
    kek = kekFromEnv(env);
  } catch {
    console.error("worker webhook send: off (LEVYRAIL_PII_KEK is not set or not usable)");
    return undefined;
  }
  // No sender without an address to build `receipt_url` from (AC-B2): like a missing key, said once,
  // and the deliveries wait. A delivery closed `retry` for it would run out its 24 hours and count
  // toward switching a customer's endpoint off for a fault that is the operator's.
  if (
    config.appOrigin !== undefined &&
    (config.appOrigin === null || !isAppOrigin(config.appOrigin))
  ) {
    console.error(
      "worker webhook send: off (LEVYRAIL_APP_ORIGIN is not set or is not https://<host>, no path and no trailing slash)",
    );
    return undefined;
  }
  const send = post ?? webhookPoster({ devPrivateHosts: new Set(config.devPrivateHosts), env });
  const stop = async (db: Db, endpointId: string): Promise<boolean> => {
    const off = await stopFailingEndpoint(db, endpointId);
    // Counts and a fixed line only: no endpoint id, no URL.
    if (off)
      console.error(
        "worker webhook send: an endpoint's last 50 deliveries ended failed or unknown and it was switched off",
      );
    return off;
  };
  // `appOrigin` is set by `loadConfig` (a string or `null`); a caller that leaves it out (tests of
  // the stop check) gets the stored event as it is.
  const appOrigin = config.appOrigin === undefined ? {} : { appOrigin: config.appOrigin };
  return { run: (db, stopped) => sendWebhooks({ db, kek, send, stop, stopped, ...appOrigin }) };
}

/** Public-page check settings: the configured CMS timeout is its deadline (Codex, #121). */
export function publicCheckSettings(
  config: WorkerConfig,
  env: Readonly<Record<string, string | undefined>>,
) {
  return { devPrivateHosts: new Set(config.devPrivateHosts), env, timeoutMs: config.cmsTimeoutMs };
}

if (import.meta.url === `file://${process.argv[1] ?? ""}`) {
  main().catch((e: unknown) => {
    console.error(startupDiagnostic(e));
    process.exit(1);
  });
}

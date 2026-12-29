import type { Db } from "@levyrail/db";
import type { ApiKeyOptions } from "@levyrail/db";
import type { AdapterRegistry, TokenKeys } from "@levyrail/actions-core";
import type { CmsReader, RuntimeEnv } from "@levyrail/contracts";
import type { AnchorAddressesResult } from "./anchor-addresses.js";
import type { PublicAnchorsReader } from "./routes/public-anchors.js";
import type { RateLimitDeps } from "./auth/rate-limit.js";
import type { E2eOutboxDeps } from "./auth/e2e-outbox.js";
import type { AuthDeps } from "./auth/magic-link.js";
import type { ErrorCounter } from "./error-counter.js";
import type { SignInCodeCounter } from "./signin-code-counter.js";
import type { ChatRouteDeps } from "./routes/chat.js";
import type { PlanReservationDeps } from "./routes/plan-reservations.js";
import type { PublicChecksDeps } from "./routes/public-checks.js";
import type { BrandingStore } from "./routes/report-branding.js";
import type { WebhookDeliveryStore, WebhookStore } from "./routes/webhooks.js";
import type { ExportStore } from "./routes/report-export.js";
import type { ClientsStore } from "./routes/clients.js";
import type { OAuthLoginDeps } from "./auth/oauth-login.js";
import type { SlackWebhookDeps } from "./routes/slack-webhook.js";
import type { TelegramWebhookDeps } from "./routes/telegram-webhook.js";
import type { ConnectorRouteDeps } from "./routes/connectors.js";
import type { ConnectOAuthDeps } from "./routes/connect-oauth.js";
import type { WoocommerceConnectStore } from "./woocommerce-connect/flow.js";
import type { MailchimpNetwork } from "./mailchimp-connect/checks.js";
import type { SlackInstallDeps, SlackSeal } from "./routes/slack-install.js";
import type { ConfirmationEmailRouteDeps } from "./routes/confirmation-email.js";
import type { EmailCheckRouteDeps } from "./routes/email-checks.js";
import type { SecondStepDeps } from "./auth/second-step/routes.js";
import type { OwnerDeps } from "./routes/owner.js";

export interface ApiDeps {
  readonly db: Db;
  /** The owner's page of totals (ADR-005 §18). Absent → nobody is the owner and the routes are not registered. */
  readonly owner?: OwnerDeps;
  /**
   * Unused since LEV-005a (tax routes archived): nothing reads `quote` or `webhookSecrets`. They
   * stay optional only so the existing test fixtures that still pass them keep compiling; they
   * go when those fixtures stop passing them (LEV-005a part 2).
   */
  readonly quote?: unknown;
  readonly webhookSecrets?: unknown;
  /**
   * The role gate (spec LEV-005 §1.3, issue #514): while it answers false, `/v1/*` and `/public/*`
   * answer 503 and touch no database. Absent (development, tests) → no gate.
   */
  readonly roleGate?: () => boolean;
  /** Per-IP rate limit (ADR-005 §2.5). Absent → requests are not counted. */
  readonly rateLimit?: RateLimitDeps;
  /** Dashboard sessions (ADR-005 §2.3). Absent → the session routes are not registered. */
  readonly session?: { readonly sessionSecret: string };
  /**
   * Sign-in routes (ADR-005). Absent → they are not registered. `disabled` → the magic-link
   * request answers 503 (`LEVYRAIL_SIGNUPS_ENABLED=false`).
   */
  readonly auth?: AuthDeps | { readonly disabled: true };
  /**
   * `POST /public/plan-reservations` (ADR-022 §4). Absent → the route is not registered; present with
   * `humanCheck: null` → it answers 503 until the check is configured.
   */
  readonly planReservations?: PlanReservationDeps;
  /**
   * `POST /public/checks` and the asker's read and withdrawal (ADR-038). Absent → the routes are not
   * registered; present with `enabled: false` → asking a check is the router's own 404 while the
   * asker's read and withdrawal keep working.
   */
  readonly publicChecks?: PublicChecksDeps;
  /**
   * `GET /internal/e2e/outbox` (ADR-005 §8 item 1). Present only with the `outbox` e-mail
   * provider; absent → the route is not registered.
   */
  readonly e2eOutbox?: E2eOutboxDeps;
  /**
   * `GET /public/diag/client-address` (ADR-005 §13): present only with
   * `LEVYRAIL_CLIENT_ADDRESS_DIAG=true` outside production; absent → the route is not registered.
   */
  readonly clientAddressDiag?: { readonly secret: string };
  /** Pepper for API keys; default: LEVYRAIL_API_KEY_PEPPER. */
  readonly apiKey?: ApiKeyOptions;
  /** `/ready`: the migration hash this build expects (default: its newest migration). */
  readonly expectedMigrationHash?: string;
  /** `/ready`: hash and journal time of the migration this build expects. */
  readonly expectedMigration?: { readonly hash: string; readonly createdAt: bigint };
  /** `/ready`: budget for the database answer, ms (default 2 000). */
  readonly readyTimeoutMs?: number;
  /** `/ready`: how long one check's result is shared, ms (default 1 000). */
  readonly readyCacheMs?: number;
  /** The environment this process runs as: the `Levyrail-Env` header of `/ready` (ready.ts). */
  readonly runtimeEnv?: RuntimeEnv;
  /** Budget per request, ms (default 10 000). */
  readonly timeoutMs?: number;
  /** ADR-005 §16: the most requests this process handles at once; over it the answer is a 503 with `Retry-After`. Absent: no ceiling (tests); `main` always gives one. */
  readonly maxInFlight?: number;
  /** ADR-005 §16 point 6: ms a request may take to send its whole body before it holds a slot (default 2 000). */
  readonly bodyDeadlineMs?: number;
  /** The count of server errors shown on `/ready` (issue #302). Default: one per app; tests give a clock. */
  readonly errorCounter?: ErrorCounter;
  /** The count of refused sign-in codes shown on `/ready` (ADR-005b §8, #2235). Default: one per app; tests give a clock. */
  readonly signInCodeCounter?: SignInCodeCounter;
  /** The most a kill switch setter waits for its locks, ms (LEVYRAIL_KILL_SWITCH_WAIT_MS, read at start-up by `loadApiConfig`, default 20 000; the route holds it at that setter's request budget − 2 s (`killSwitchBudgetMs`, 20 s at the defaults) and at 0.5 s or more; docs/lev-012/spec.md §5.1). When it is set, `POST /v1/kill-switch` gets its own request budget: `killSwitchBudgetMs`. */
  readonly killSwitchWaitMs?: number;
  readonly logger?: {
    error(message: string, error?: unknown): void;
    /** One line without a secret, an address or an id (ADR-005 §19); absent in tests. */
    info?(message: string): void;
  };
  /**
   * Connector accounts (F1 §5b): the sealing key and the bounded GET of the key check. Absent →
   * `LEVYRAIL_CONNECTOR_SECRET_KEY` and the production reader.
   */
  readonly connectors?: ConnectorRouteDeps;
  /**
   * Reads CMS posts for the action routes (draft check at proposal). Resolves each site's
   * credential on the server from its `credentialRef`. Absent → a new managed proposal
   * (`POST /v1/actions`) answers 403 `execution_mode_not_allowed` (#738); replays and delegated
   * proposals never read the CMS.
   */
  readonly cmsReader?: CmsReader;
  /**
   * The action types a delegated proposal may name (ADR-006 §2.1). Default: the built-in
   * adapters, as the worker's `DEFAULT_REGISTRY`. Tests give their own.
   */
  readonly registry?: AdapterRegistry;
  /**
   * The signing keys of execution tokens (ADR-007 §2.3; `LEVYRAIL_TOKEN_KEYS` and
   * `LEVYRAIL_TOKEN_ACTIVE_KID`, read at start-up). Absent → the token route answers 503.
   */
  readonly tokenKeys?: TokenKeys;
  /**
   * The most seconds an execution token may live (ADR-007 §2.3; `LEVYRAIL_EXECUTION_TOKEN_TTL_SECONDS`
   * at wiring): a deployment may only lower the 600 s, a request may only ask for less still.
   */
  readonly tokenTtlSeconds?: number;
  /**
   * `LEVYRAIL_RECEIPT_ISSUER` (ADR-018a §2.2): the public origin whose receipt keys this API lists
   * at `/.well-known/levyrail-receipt-keys.json`. Absent → that route answers 503.
   */
  readonly receiptIssuer?: string;
  /**
   * The checked `LEVYRAIL_ANCHOR_ADDRESSES` (ADR-023 §5.4), served at
   * `/.well-known/levyrail-anchor-addresses.json`. Absent or refused → that route answers 503.
   */
  readonly anchorAddresses?: AnchorAddressesResult;
  /**
   * The reader of the public roots (ADR-035 §6.1), behind `GET /public/anchors*`. Absent → those
   * routes are not mounted (no empty list is served that would look complete).
   */
  readonly publicAnchors?: PublicAnchorsReader;
  /** Currency of receipt cost lines (LEVYRAIL_COST_CURRENCY at wiring); default USD. */
  readonly costCurrency?: string;
  /**
   * Actions an org may create per UTC day (ADR-005 §2.10; `LEVYRAIL_FREE_DAILY_ACTIONS` at
   * wiring). Default 100, the ADR's default: an unset value never means "no quota". 0 is
   * allowed and refuses every proposal (a deliberate "closed" setting, not a kill switch: no
   * audit row, no reason). The limit applies to every org until plans exist (hard rule 16).
   */
  readonly dailyActionLimit?: number;
  /**
   * Verifications an org may create per UTC day (ADR-032 §3.8; `LEVYRAIL_FREE_VERIFICATIONS_PER_DAY`
   * at wiring). Default 20; 0 refuses every new verification. Counted apart from actions.
   */
  readonly dailyVerificationLimit?: number;
  /**
   * The limit an org's sandbox budget is made with on its first sandbox hold (ADR-014 §2.2;
   * `LEVYRAIL_SANDBOX_BUDGET_MICROS` at wiring), bigint micro-units. Absent: a sandbox key's
   * proposal cannot take a hold and fails (a wiring error, never a silent real hold).
   */
  readonly sandboxBudgetLimitMicros?: bigint;
  /**
   * Verify only (ADR-032 §3.5): the key of `expected_sha256` (`LEVYRAIL_VERIFY_HASH_KEY` at wiring).
   * Unset: nothing hashes `expected`, and the route that needs it answers 503.
   */
  readonly verifyHashKey?: Uint8Array;
  /** How long `POST /v1/verifications` waits for the read (ADR-032 §3.2: 10 s) and how often it looks. */
  readonly verifyWait?: { readonly syncWaitMs?: number; readonly pollMs?: number };
  /** Clock of the action routes; default: the system clock. */
  readonly now?: () => Date;
  /**
   * Chat linking (spec §4.15; F2 §2): the HMAC key of link codes (`LEVYRAIL_CHAT_CODE_KEY`,
   * decoded at wiring). Absent → the chat routes are not registered.
   */
  readonly chat?: ChatRouteDeps;
  /**
   * Sign-in with Google or GitHub (ADR-011 §2.2, §2.7): the providers that are on. Used only with
   * the sign-in routes (`auth`, not switched off) and the session secret; absent → none is on.
   */
  readonly oauthLogin?: OAuthLoginDeps;
  /**
   * The Telegram webhook (F2 §2, §4 step 1; not in the public OpenAPI): the webhook secret
   * (`LEVYRAIL_TELEGRAM_WEBHOOK_SECRET`). Registered only together with `chat`, whose key the
   * codes are checked with.
   */
  readonly telegram?: TelegramWebhookDeps;
  /**
   * The Slack webhook (F2 §2, §4 step 1, §6; not in the public OpenAPI): the signing secret
   * (`LEVYRAIL_SLACK_SIGNING_SECRET`). Registered only together with `chat`.
   */
  readonly slack?: SlackWebhookDeps;
  /**
   * E-mail checks of alert destinations (spec §4.15): the sender and the dashboard origin of the
   * link (the same as the sign-in link's). Absent → the e-mail check routes are not registered.
   */
  readonly emailChecks?: EmailCheckRouteDeps;
  /**
   * The client org's confirmation address (ADR-034 §3.2): the sender of the code mail and its limits.
   * Absent → the routes exist and the `PUT` answers `503` and stores nothing (no code could be sent).
   */
  readonly confirmationEmail?: ConfirmationEmailRouteDeps;
  /**
   * The report branding of the org (F3 §3, api-spec §4.12a). Absent → the two routes are not
   * registered.
   */
  readonly branding?: BrandingStore;
  /**
   * The audit export of a month (ADR-027 §2.7, api-spec §4.12b): the windowed read and the record
   * of each export. Absent → the route is not registered.
   */
  readonly reportExport?: ExportStore;
  /**
   * The webhook endpoints of the org (ADR-028 §2.6, api-spec §4.19). Absent → the routes are not
   * registered; `main.ts` gives it only when `LEVYRAIL_PII_KEK` opens the vault that keeps the secrets.
   */
  readonly webhooks?: WebhookStore;
  /** The deliveries half (list, test, resend); the routes exist only with both halves. */
  readonly webhookDeliveries?: WebhookDeliveryStore;
  /**
   * The connect buttons (ADR-011 §2.5, §2.7): the providers that are on, the flow store, the calls
   * to the providers and the web's origin. The session gate, the sealing key and the reader are
   * the connector routes' own. Absent → the two routes are not registered (404, as before).
   */
  readonly connectOAuth?: Pick<ConnectOAuthDeps, "providers" | "flows" | "fetch" | "appOrigin">;
  /**
   * The WooCommerce connect (spec docs/connectors/woocommerce.md §5, ADR-011c): the flow store and
   * the dashboard's origin. The session gate, the sealing key and the limits are the app's own.
   * Absent → the three routes are not registered (404); `main.ts` gives it only when
   * `LEVYRAIL_WOOCOMMERCE_CONNECT` is `on` and sign-in is configured.
   */
  readonly woocommerceConnect?: {
    readonly store: WoocommerceConnectStore;
    readonly appOrigin: string;
  };
  /**
   * The Mailchimp connect (spec §6.6g, docs/connectors/mailchimp.md §5): `POST
   * /v1/connectors/mailchimp/connect`. Absent → the route is not registered (404); `main.ts` gives it
   * only when `LEVYRAIL_MAILCHIMP_CONNECT` is `on` and sign-in is configured. `network` is for tests of
   * the account read (a local server, a development CA); `main.ts` never sets it.
   */
  readonly mailchimpConnect?: { readonly network?: MailchimpNetwork };
  /**
   * The Slack installation (api-spec §4.15): the app, the store, the call to Slack, the web's
   * origin and the seal of a bot token. The session gate and the sealing key are the connector
   * routes' own. Absent, or no sealing key → the four routes are not registered (404).
   */
  readonly slackInstall?: Pick<SlackInstallDeps, "client" | "store" | "fetch" | "appOrigin"> & {
    readonly seal: SlackSeal;
  };
  /** `LEVYRAIL_FREE_MAX_KEYS` (ADR-005 §2.9): unrevoked API keys per org; default 10. */
  readonly maxLiveKeys?: number;
  /**
   * The clients of an account (ADR-005 §12): list, add, switch. Absent → the three routes are not
   * registered. Present → the session secret and the rate-limit settings must be too.
   */
  readonly clients?: ClientsStore;
  /**
   * A customer's second step at sign-in (ADR-041, proposed): the routes of a signed-in person
   * and, with its `tickets`, the half between the two steps (§2.4). Absent → no route is registered and
   * the first step answers as before. `main.ts` does not pass it yet: the routes are not in the
   * OpenAPI document, and the functions of migration 0206 do not name a ticket's person, whose id
   * opens every sealed value (§3).
   */
  readonly secondStep?: SecondStepDeps;
  /** `LEVYRAIL_FREE_MAX_CLIENTS` (ADR-005 §12 item 10): client orgs per account; default 3. */
  readonly maxClients?: number;
  /** `LEVYRAIL_RL_CLIENTS_PER_HOUR` (ADR-005 §12 item 11): adds and switches per person; default 30. */
  readonly clientsPerHour?: number;
}

/** The setter answers `kill_switch_busy` this long before its request budget ends. */
export const KILL_SWITCH_MARGIN_MS = 2_000;

/**
 * The request budget of `POST /v1/kill-switch`, ms (issue #542 item 2, docs/lev-012/spec.md §5.1).
 * The setter may wait for its locks longer than an ordinary request lives: the budget is
 * `max(timeoutMs, killSwitchWaitMs + 2 s)`, 22 s at the defaults of `loadApiConfig`, so that the
 * route's own `kill_switch_busy` ("nothing was switched") comes before the anonymous time-out.
 * The request-budget middleware and the route both use it: the route waits for its locks up to
 * `killSwitchBudgetMs(deps) - KILL_SWITCH_MARGIN_MS` (#542 item 2, `routes/kill-switch.ts`). Without
 * `killSwitchWaitMs` (an app built without the start-up configuration) it is the ordinary budget.
 */
export function killSwitchBudgetMs(deps: Pick<ApiDeps, "timeoutMs" | "killSwitchWaitMs">): number {
  const timeoutMs = deps.timeoutMs ?? 10_000;
  if (deps.killSwitchWaitMs === undefined) return timeoutMs;
  return Math.max(timeoutMs, deps.killSwitchWaitMs + KILL_SWITCH_MARGIN_MS);
}

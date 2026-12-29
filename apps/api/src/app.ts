import { type Context, Hono } from "hono";
import { connectorKeyFromEnv } from "@levyrail/db";
import { type Env, credentialLimit } from "./auth.js";
import { ipRateLimit } from "./auth/rate-limit.js";
import { inFlightLimit } from "./in-flight-limit.js";
import { registerE2eOutboxRoute } from "./auth/e2e-outbox.js";
import {
  providersOn,
  registerAuthProviders,
  registerOAuthLoginCallback,
  registerOAuthLoginStart,
} from "./auth/oauth-login.js";
import {
  registerClientAddressDiagRoute,
  registerE2eClientAddressRoute,
} from "./auth/e2e-client-address.js";
import { registerSessionRoutes, sessionTagOnAnswers } from "./auth/session.js";
import { registerMagicLinkRequest, registerSignInDisabled } from "./auth/magic-link.js";
import { registerMagicLinkVerify } from "./auth/magic-link-verify.js";
import { registerSignInCodeVerify } from "./auth/sign-in-code-verify.js";
import { registerSecondStepRoutes } from "./auth/second-step/routes.js";
import { type ApiDeps, killSwitchBudgetMs } from "./deps.js";
import { problemResponse } from "./problems.js";
import { ERRORS_HEADER, ErrorCounter } from "./error-counter.js";
import { SIGNIN_CODE_HEADER, SignInCodeCounter } from "./signin-code-counter.js";
import { noStoreUnderV1 } from "./no-store.js";
import { withSecurityHeaders } from "./security-headers.js";
import { registerReadyRoute } from "./ready.js";
import { registerActionWriteRoutes } from "./routes/actions.js";
import { registerActionReadRoutes } from "./routes/actions-read.js";
import { registerConfirmationRequestRoutes } from "./routes/confirmation-requests.js";
import { registerConfirmationRoutes } from "./routes/confirmations.js";
import { registerConfirmationEmailRoutes } from "./routes/confirmation-email.js";
import { registerEvidencePackRoutes } from "./routes/evidence-pack.js";
import { registerUndoRoute } from "./routes/undo.js";
import { registerVerificationRoutes, verifySyncBudgetMs } from "./routes/verifications.js";
import { registerExecutionResultRoute } from "./routes/execution-result.js";
import { registerResolutionRoute } from "./routes/resolution.js";
import { registerBudgetRoute } from "./routes/budget.js";
import { registerExecutionTokenRoute } from "./routes/execution-token.js";
import { registerUsageRoute } from "./routes/usage.js";
import { registerPolicyRoutes } from "./routes/policy.js";
import { registerKillSwitchRoutes } from "./routes/kill-switch.js";
import { registerAnomalyRoutes } from "./routes/anomaly.js";
import { boundedKeyCheckGet, registerConnectorRoutes } from "./routes/connectors.js";
import { registerPublicationRoute } from "./routes/publication.js";
import { registerVerificationPublicationRoute } from "./routes/verification-publication.js";
import { registerConnectOAuthRoutes } from "./routes/connect-oauth.js";
import { registerWalletRoutes } from "./routes/wallets.js";
import { registerChatRoutes } from "./routes/chat.js";
import { registerSlackInstallRoutes } from "./routes/slack-install.js";
import { registerSlackWebhook } from "./routes/slack-webhook.js";
import { registerTelegramWebhook } from "./routes/telegram-webhook.js";
import { registerEmailCheckRoutes } from "./routes/email-checks.js";
import { registerNotificationSettingsRoutes } from "./routes/notification-settings.js";
import { registerPolicyPreviewRoutes } from "./routes/policy-preview.js";
import { registerOnboardingRoutes } from "./routes/onboarding.js";
import { registerOwnerRoutes } from "./routes/owner.js";
import { registerAgentVerifiedRateRoutes } from "./routes/agents-verified-rate.js";
import { registerReportBrandingRoutes } from "./routes/report-branding.js";
import { registerWebhookDeliveryRoutes } from "./routes/webhook-deliveries.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";
import { registerReportExportRoutes } from "./routes/report-export.js";
import { registerClientRoutes } from "./routes/clients.js";
import { registerReportRoutes } from "./routes/report.js";
import { registerPlanReservationRoute } from "./routes/plan-reservations.js";
import { publicCheckBudgetMs, registerPublicCheckRoutes } from "./routes/public-checks.js";
import { registerConfirmationLinkRoutes } from "./routes/confirmation-link.js";
import { registerPublicReceiptRoute } from "./routes/public-receipt.js";
import { registerPublicVerificationRoute } from "./routes/public-verification.js";
import { registerAnchorAddressesRoute } from "./routes/anchor-addresses.js";
import { registerPublicAnchorsRoutes } from "./routes/public-anchors.js";
import { registerPublicOpenApiRoute } from "./routes/openapi-public.js";
import { registerReceiptKeysRoute } from "./routes/receipt-keys.js";
import { registerMailchimpConnectRoute } from "./mailchimp-connect/routes.js";
import { woocommerceLimits } from "./woocommerce-connect/limits.js";
import { registerWoocommerceConnectRoutes } from "./woocommerce-connect/routes.js";
import { registerApiKeyRoutes } from "./auth/api-keys.js";

/** The Levyrail HTTP API v1. Every error is `application/problem+json` (RFC 9457). */
export function createApp(deps: ApiDeps): Hono<Env> {
  const app = new Hono<Env>();
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const errorCounter = deps.errorCounter ?? new ErrorCounter();
  const signInCodeCounter = deps.signInCodeCounter ?? new SignInCodeCounter();

  // Outermost, so it sees the answer that leaves: unexpected server errors of the last five
  // minutes, shown on /ready for the probe (issue #302). A 503 is not counted here: routes send it
  // on purpose (sign-up switched off, kill switch busy, the role gate, /ready itself), and anyone
  // could raise the number with those. The one 503 that is a fault, a request out of time, is
  // counted where it is made, below.
  app.use("*", async (c: Context<Env>, next) => {
    await next();
    if (c.req.path === "/ready") {
      c.res.headers.set(ERRORS_HEADER, String(errorCounter.count()));
      c.res.headers.set(SIGNIN_CODE_HEADER, String(signInCodeCounter.count()));
    } else if (c.res.status >= 500 && c.res.status !== 503) errorCounter.record();
  });

  // The security headers on every answer that does not set its own (finding X3). Inside the
  // counter above and outside every other middleware, so the 503 of the time budget and of the
  // closed gate carry them too.
  app.use("*", async (c: Context<Env>, next) => {
    await next();
    // Assigned only when a copy was made: under `serve()` the lightweight `Response` loses the headers
    // set in place before (RateLimit-*, Levyrail-Session) when `c.res` is assigned (review of #2271).
    const out = withSecurityHeaders(c.res);
    if (out !== c.res) c.res = out;
  });

  // ADR-005 §17: nothing under /v1 is stored by a cache unless its route says so. Same layer as the
  // security headers, so the refusals and the 503s of the layers below carry it too.
  app.use("*", noStoreUnderV1());

  // ADR-005 §16 (L2-1): a ceiling on requests in flight, outside the time budget and every limiter,
  // so that a refusal for load costs no database call and no counter write; a body is received first (point 6).
  if (deps.maxInFlight !== undefined) {
    const logger = deps.logger;
    app.use(
      "*",
      inFlightLimit({
        max: deps.maxInFlight,
        ...(deps.bodyDeadlineMs === undefined ? {} : { bodyDeadlineMs: deps.bodyDeadlineMs }),
        ...(logger === undefined
          ? {}
          : {
              log: (m: string) => {
                logger.error(m);
              },
            }),
      }),
    );
  }

  // An answer to a live session names that session (`Levyrail-Session`, ADR-005 §9), whatever its
  // status: outside the time budget below, so the 503 of a request that ran out of time carries
  // it too.
  if (deps.session !== undefined) app.use("/v1/*", sessionTagOnAnswers());

  // Time budget per request. Two calls have a longer one: the kill switch setter (#542 item 2),
  // which may wait for its locks beyond an ordinary request's life and says so itself, and the
  // verification call (T14), which waits up to its sync wait before it answers 202.
  const setterBudgetMs = killSwitchBudgetMs(deps);
  app.use("*", async (c: Context<Env>, next) => {
    // The verification call waits up to its own sync wait before it answers 202 (ADR-032 §3.2), so its
    // budget is that wait plus time to answer: a budget equal to the wait would end first (T14).
    const budgetMs =
      c.req.method === "POST" && c.req.path === "/v1/kill-switch"
        ? setterBudgetMs
        : c.req.method === "POST" && c.req.path === "/v1/verifications"
          ? verifySyncBudgetMs(deps, timeoutMs)
          : c.req.method === "POST" && c.req.path === "/public/checks"
            ? publicCheckBudgetMs(deps, timeoutMs)
            : timeoutMs;
    // The start of the request, for the steps that use part of the budget (ADR-005 §19).
    (c as unknown as { set(key: string, ms: unknown): void }).set(
      "requestStartedAt",
      performance.now(),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => {
        resolve("late");
      }, budgetMs);
    });
    const won = await Promise.race([next().then(() => "done" as const), late]);
    clearTimeout(timer);
    if (won === "late") {
      errorCounter.record();
      c.res = problemResponse(c, "service_unavailable", { detail: "request timed out" });
    }
  });

  // Nothing is served on a database login that nobody has checked (spec LEV-005 §1.3); /health,
  // /ready and the like stay outside. Before the limiter, so a closed gate does no database work.
  const roleGate = deps.roleGate;
  if (roleGate !== undefined) {
    const closed = async (c: Context<Env>, next: () => Promise<void>) => {
      if (roleGate()) return next();
      return problemResponse(
        c,
        "service_unavailable",
        { detail: "the database login has not been checked yet" },
        { "Retry-After": "5" },
      );
    };
    app.use("/v1/*", closed);
    app.use("/public/*", closed);
    // The chat webhooks and the e2e paths sit under /internal (C4-TG-GATE, #1360): a button press with
    // the right secret decides an approval, so it must not run before the role check either.
    app.use("/internal/*", closed);
    // The receipt keys are public and read the database like /public: same gate (ADR-018 §5).
    app.use("/.well-known/levyrail-receipt-keys.json", closed);
    // The anchor addresses read no table, but their limiter below does: the gate comes first, so a
    // closed gate does no database work (spec LEV-005 §1.3).
    app.use("/.well-known/levyrail-anchor-addresses.json", closed);
    // The public OpenAPI document reads no table either; its limiter below does, so the same order.
    app.use("/openapi.json", closed);
  }

  // Per-IP limit first: before any credential lookup (ADR-005 §2.5). /health and /ready are
  // outside it (the platform polls them; /ready is single-flight).
  if (deps.rateLimit !== undefined) {
    app.use("/v1/*", ipRateLimit(deps.db, deps.rateLimit, "ip"));
    app.use("/public/*", ipRateLimit(deps.db, deps.rateLimit, "ip_public"));
    // An anonymous read of the database, so the public counter too (one IP, one budget for both).
    app.use(
      "/.well-known/levyrail-receipt-keys.json",
      ipRateLimit(deps.db, deps.rateLimit, "ip_public"),
    );
    // The route itself reads no table, but it is as anonymous and as public: the same budget.
    app.use(
      "/.well-known/levyrail-anchor-addresses.json",
      ipRateLimit(deps.db, deps.rateLimit, "ip_public"),
    );
    // As public and as anonymous: the same budget.
    app.use("/openapi.json", ipRateLimit(deps.db, deps.rateLimit, "ip_public"));
  }

  app.get("/health", (c) => c.json({ status: "ok" }));
  registerReadyRoute(app, deps);

  // Dashboard session routes exist only when the session secret is wired (ADR-005 §2.3).
  if (deps.session !== undefined)
    registerSessionRoutes(app as unknown as Hono, {
      db: deps.db,
      sessionSecret: deps.session.sessionSecret,
    });
  // Sign-in routes exist only when their dependencies are wired (auth pool, ADR-005a).
  if (deps.auth !== undefined) {
    if ("disabled" in deps.auth) registerSignInDisabled(app as unknown as Hono);
    else {
      // The key of the sign-in code is derived from the session secret (ADR-005b §2.1). Only where
      // the code is switched on (LEVYRAIL_SIGNIN_CODE_ENABLED, default off) and its verify route
      // exists too: a code that no route accepts is never sent, whatever the caller passed in.
      const requestDeps = { ...deps.auth };
      Reflect.deleteProperty(requestDeps, "signInCodeSecret");
      registerMagicLinkRequest(app as unknown as Hono, {
        ...requestDeps,
        ...(deps.session === undefined || deps.auth.verify?.signInCode !== true
          ? {}
          : { signInCodeSecret: deps.session.sessionSecret }),
      });
      const verify = deps.auth.verify;
      if (verify !== undefined) {
        // The session secret signs the cookie the route sets: no secret, no route (ADR-005 §2.3).
        if (deps.session === undefined)
          throw new RangeError(
            "the verify route needs the session secret (LEVYRAIL_SESSION_SECRET)",
          );
        const verifyDeps = {
          authDb: deps.auth.authDb,
          db: deps.db,
          sessionSecret: deps.session.sessionSecret,
          ipHashKey: deps.auth.ipHashKey,
          ...(deps.auth.trustedProxyHops === undefined
            ? {}
            : { trustedProxyHops: deps.auth.trustedProxyHops }),
          ...(deps.auth.clientAddress === undefined
            ? {}
            : { clientAddress: deps.auth.clientAddress }),
          ...(verify.verifyIpPerHour === undefined
            ? {}
            : { verifyIpPerHour: verify.verifyIpPerHour }),
          signupsPerIpDay: verify.signupsPerIpDay,
          ...(verify.signupsOpen === undefined ? {} : { signupsOpen: verify.signupsOpen }),
          freeBudgetMicros: verify.freeBudgetMicros,
          ...(deps.secondStep?.tickets === undefined ? {} : { secondStep: true }),
          ...(deps.auth.hitTimeoutMs === undefined ? {} : { hitTimeoutMs: deps.auth.hitTimeoutMs }),
          ...(deps.auth.logger === undefined ? {} : { logger: deps.auth.logger }),
          ...(deps.auth.socketAddress === undefined
            ? {}
            : { socketAddress: deps.auth.socketAddress }),
        };
        registerMagicLinkVerify(app as unknown as Hono, verifyDeps);
        // The six-digit code of the same e-mail (ADR-005b): the same settings, the same IP bucket,
        // and only while it is switched on, together with the e-mail text above.
        if (verify.signInCode === true)
          registerSignInCodeVerify(app as unknown as Hono, verifyDeps, signInCodeCounter);
      }
    }
  }
  // Sign-in with a provider (ADR-011 §2.2): only beside the magic link, which ends every sign-in.
  const signIn =
    deps.auth !== undefined && !("disabled" in deps.auth) && deps.session !== undefined
      ? { auth: deps.auth, secret: deps.session.sessionSecret }
      : undefined;
  registerAuthProviders(app as unknown as Hono, signIn ? providersOn(deps.oauthLogin) : []);
  if (signIn !== undefined && deps.oauthLogin !== undefined) {
    registerOAuthLoginStart(app as unknown as Hono, signIn.auth, deps.oauthLogin, signIn.secret);
    registerOAuthLoginCallback(app as unknown as Hono, signIn.auth, deps.oauthLogin, signIn.secret);
  }
  // ADR-022 §4: one route, own gate (the human check); it answers 503 until that check is configured.
  if (deps.planReservations !== undefined)
    registerPlanReservationRoute(app as unknown as Hono, deps.planReservations);
  // ADR-038: the check of a public page without an account; dark unless LEVYRAIL_PUBLIC_CHECK is `on`.
  if (deps.publicChecks !== undefined) registerPublicCheckRoutes(app, deps.publicChecks);
  if (deps.e2eOutbox !== undefined) registerE2eOutboxRoute(app, deps.e2eOutbox);
  // The same secret and the same gate as the outbox; it also needs the per-IP settings it reports on.
  if (deps.e2eOutbox !== undefined && deps.rateLimit !== undefined)
    registerE2eClientAddressRoute(app, {
      secret: deps.e2eOutbox.secret,
      ipHashKey: deps.rateLimit.ipHashKey,
      trustedProxyHops: deps.rateLimit.trustedProxyHops ?? 0,
      ...(deps.rateLimit.clientAddress === undefined
        ? {}
        : { clientAddress: deps.rateLimit.clientAddress }),
      ...(deps.rateLimit.socketAddress === undefined
        ? {}
        : { socketAddress: deps.rateLimit.socketAddress }),
    });
  // ADR-005 §13: the same answer under `/public/*`, which the web's rewrite reaches; flag-gated.
  if (deps.clientAddressDiag !== undefined && deps.rateLimit !== undefined)
    registerClientAddressDiagRoute(app, {
      secret: deps.clientAddressDiag.secret,
      ipHashKey: deps.rateLimit.ipHashKey,
      trustedProxyHops: deps.rateLimit.trustedProxyHops ?? 0,
      ...(deps.rateLimit.clientAddress === undefined
        ? {}
        : { clientAddress: deps.rateLimit.clientAddress }),
      ...(deps.rateLimit.socketAddress === undefined
        ? {}
        : { socketAddress: deps.rateLimit.socketAddress }),
    });
  registerActionWriteRoutes(app, deps);
  registerActionReadRoutes(app, deps);
  registerUndoRoute(app, deps);
  registerVerificationRoutes(app, deps);
  registerEvidencePackRoutes(app, deps);
  registerConfirmationRequestRoutes(app, deps);
  registerConfirmationRoutes(app, deps);
  registerExecutionTokenRoute(app, deps);
  registerExecutionResultRoute(app, deps);
  registerResolutionRoute(app, deps);
  registerBudgetRoute(app, deps);
  registerUsageRoute(app, deps);
  registerPolicyRoutes(app, deps);
  registerKillSwitchRoutes(app, deps);
  registerAnomalyRoutes(app, deps);
  registerConnectorRoutes(app, deps);
  registerPublicationRoute(app, deps);
  registerVerificationPublicationRoute(app, deps);
  // The connect buttons (ADR-011 §2.5): the session gate, sealing key and reader of the connector
  // routes (their defaults when `connectors` is not passed).
  if (deps.connectOAuth !== undefined) {
    const { key, get } = deps.connectors ?? {
      key: connectorKeyFromEnv(),
      get: boundedKeyCheckGet({ devPrivateHosts: new Set() }),
    };
    registerConnectOAuthRoutes(app, {
      ...deps.connectOAuth,
      signedIn: { deps },
      key,
      get,
      ...(deps.logger === undefined ? {} : { logger: deps.logger }),
    });
  }
  // The WooCommerce connect (spec docs/connectors/woocommerce.md §5): a store's key by the store's own
  // approve screen. A store of the deployment itself is refused; no private address is allowed.
  if (deps.woocommerceConnect !== undefined) {
    const { store, appOrigin } = deps.woocommerceConnect;
    registerWoocommerceConnectRoutes(app, {
      store,
      key: deps.connectors?.key ?? connectorKeyFromEnv() ?? null,
      appOrigin,
      network: { devPrivateHosts: new Set() },
      ownHosts: new Set([new URL(appOrigin).host]),
      signedIn: { deps },
      // Without rate-limit settings there is no limiting, as for every route: only unit tests of routes
      // run that way; main.ts always passes them.
      limits:
        deps.rateLimit === undefined
          ? { start: () => Promise.resolve(null), callback: async (_c, next) => next() }
          : woocommerceLimits(deps.db, deps.rateLimit),
      ...(deps.logger === undefined ? {} : { logger: deps.logger }),
    });
  }
  // The Mailchimp connect (spec §6.6g): a pasted key, one account read on the key's own data center.
  // The sealing key is the connector routes'; no sealing key answers 503 at the route.
  if (deps.mailchimpConnect !== undefined)
    registerMailchimpConnectRoute(app, deps, {
      key: deps.connectors?.key ?? connectorKeyFromEnv() ?? null,
      network: deps.mailchimpConnect.network ?? { devPrivateHosts: new Set() },
    });
  registerWalletRoutes(app, deps);
  // Chat linking exists only with its code key (spec §4.15), as the session routes with theirs.
  if (deps.chat !== undefined) registerChatRoutes(app, deps, deps.chat);
  // The Slack installation (spec §4.15): only with the connector routes' sealing key.
  const slackKey =
    deps.slackInstall === undefined ? null : (deps.connectors?.key ?? connectorKeyFromEnv());
  if (deps.slackInstall !== undefined && slackKey !== null) {
    const { seal, ...slack } = deps.slackInstall;
    registerSlackInstallRoutes(app, {
      ...slack,
      signedIn: { deps },
      sealInstallation: (binding, token) => seal(slackKey, binding, token),
      ...(deps.logger === undefined ? {} : { logger: deps.logger }),
    });
  }
  if (deps.chat !== undefined && deps.telegram !== undefined)
    registerTelegramWebhook(app, deps, deps.chat, deps.telegram);
  if (deps.chat !== undefined && deps.slack !== undefined)
    registerSlackWebhook(app, deps, deps.chat, deps.slack);
  registerNotificationSettingsRoutes(app, deps);
  registerPolicyPreviewRoutes(app, deps);
  registerReportRoutes(app, deps);
  registerOnboardingRoutes(app, deps);
  if (deps.owner !== undefined) registerOwnerRoutes(app, deps, deps.owner);
  registerAgentVerifiedRateRoutes(app, deps);
  registerPublicReceiptRoute(app, deps);
  registerPublicVerificationRoute(app, deps);
  registerConfirmationLinkRoutes(app, deps);
  registerReceiptKeysRoute(app, deps);
  registerAnchorAddressesRoute(app, deps);
  registerPublicAnchorsRoutes(app, deps);
  registerPublicOpenApiRoute(app);
  if (deps.branding !== undefined) registerReportBrandingRoutes(app, deps, deps.branding);
  // The audit export reads and records through its store only (ADR-027 §2.7).
  if (deps.reportExport !== undefined) registerReportExportRoutes(app, deps, deps.reportExport);
  // The webhook endpoints (ADR-028 §2.6): only with their store, which needs the vault key.
  if (deps.webhooks !== undefined) registerWebhookRoutes(app, deps, deps.webhooks);
  if (deps.webhooks !== undefined && deps.webhookDeliveries !== undefined)
    registerWebhookDeliveryRoutes(app, deps, deps.webhooks, deps.webhookDeliveries);
  // The clients of an account (ADR-005 §12): only with their store, as the branding.
  if (deps.clients !== undefined) registerClientRoutes(app, deps, deps.clients);
  // E-mail checks send mail: they exist only with a sender and the dashboard origin (§4.15).
  if (deps.emailChecks !== undefined) registerEmailCheckRoutes(app, deps, deps.emailChecks);
  registerConfirmationEmailRoutes(app, deps, deps.confirmationEmail);
  // Self-service API keys are session only (ADR-005 §2.9): they exist with the session routes.
  if (deps.session !== undefined)
    registerApiKeyRoutes(app as unknown as Hono, {
      db: deps.db,
      sessionSecret: deps.session.sessionSecret,
      ...(deps.apiKey === undefined ? {} : { apiKey: deps.apiKey }),
      ...(deps.maxLiveKeys === undefined ? {} : { maxLiveKeys: deps.maxLiveKeys }),
      credentialLimit: (bucket) => credentialLimit(deps, bucket),
      ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
      ...(deps.logger?.info === undefined
        ? {}
        : {
            logger: {
              info: (message: string) => {
                deps.logger?.info?.(message);
              },
            },
          }),
    });

  // A customer's second step (ADR-041, proposed): only when it is wired.
  if (deps.secondStep !== undefined) registerSecondStepRoutes(app, deps, deps.secondStep);

  app.notFound((c) => problemResponse(c, "not_found"));
  app.onError((e, c) => {
    deps.logger?.error("unhandled error", e);
    return problemResponse(c, "internal");
  });
  return app;
}

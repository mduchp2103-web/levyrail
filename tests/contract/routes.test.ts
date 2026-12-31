// LEV-014 (issue #314, C2): the document and the routes of the app agree, with EVERY optional
// dependency wired. A route that exists only when a dependency is passed (the sign-in and session
// routes) cannot hide from this test the way it hid from the harness app of apps/api, which passes
// none. Nothing is called: the routes are only listed.
import { createApp } from "@levyrail/api";
import { describe, expect, it } from "vitest";
import { loadDoc, operations } from "./doc.js";

const app = createApp({
  db: {} as never,
  session: { sessionSecret: "s".repeat(32) },
  auth: {
    authDb: {} as never,
    limitDb: {} as never,
    humanCheck: {} as never,
    emailSender: {} as never,
    ipHashKey: "k".repeat(32),
    appOrigin: "https://app.example.test",
    verify: { signupsPerIpDay: 5, freeBudgetMicros: 5_000_000n, signInCode: true },
  },
  chat: { codeKey: new Uint8Array(32) },
  emailChecks: { emailSender: {} as never, appOrigin: "https://app.example.test" },
  oauthLogin: {
    providers: {
      google: { clientId: "g", clientSecret: "g" },
      github: { clientId: "h", clientSecret: "h" },
    },
  },
  telegram: { webhookSecret: "w".repeat(32) },
  branding: {} as never,
  webhooks: {} as never,
  webhookDeliveries: {} as never,
  reportExport: {} as never,
  clients: {} as never,
  rateLimit: {
    ipHashKey: "k".repeat(32),
    socketAddress: () => "203.0.113.7",
    ipPerMinute: 10,
    keyPerMinute: 10,
  },
  connectOAuth: {
    providers: { notion: { clientId: "n", clientSecret: "n" } },
    flows: {} as never,
    fetch: {} as never,
    appOrigin: "https://app.example.test",
  },
  woocommerceConnect: { store: {} as never, appOrigin: "https://app.example.test" },
  // The Slack installation also needs the connector sealing key (spec §4.15).
  connectors: { key: {} as never, get: {} as never },
  slackInstall: {
    client: { clientId: "slack-id", clientSecret: "slack-secret" },
    store: {} as never,
    fetch: {} as never,
    appOrigin: "https://app.example.test",
    seal: {} as never,
  },
});

/** `GET /v1/actions/{id}`: the form of the document, for a route registered as `/v1/actions/:id`. */
const routes = new Set(
  app.routes
    .filter((r) => r.method !== "ALL")
    .map((r) => `${r.method} ${r.path.replace(/:([A-Za-z_]+)/g, "{$1}")}`),
);
const doc = loadDoc();
const documented = operations(doc, { legacy: false });
const key = (o: { method: string; path: string }) => `${o.method} ${o.path}`;
/** Probes of the deployment, not the public contract. */
const PROBES = new Set(["GET /ready"]);
/**
 * Called by a provider or a test harness, not by a customer (F2 spec §7, §8 item 7; agreed with C4,
 * #278 7512575289): under `/internal/`, never in the public document or the SDKs.
 */
const internal = (r: string) => r.split(" ")[1]?.startsWith("/internal/") === true;

describe("the routes of the app, every dependency wired", () => {
  it("include the routes that exist only behind an optional dependency", () => {
    // if these two are missing the test would not see what it exists to see
    for (const route of [
      "POST /v1/auth/magic-link",
      "POST /v1/auth/magic-link/verify",
      "GET /v1/session",
      "DELETE /v1/session",
      "POST /v1/chat/links",
      "POST /v1/notifications/email-checks",
      "POST /v1/auth/oauth/{provider}/start",
      "GET /v1/auth/oauth/{provider}/callback",
      "POST /internal/chat/telegram",
    ])
      expect(routes, route).toContain(route);
  });

  it("are all in the OpenAPI document (a route that is not documented is not a contract)", () => {
    const inDoc = new Set(documented.map(key));
    const missing = [...routes]
      .filter((r) => !PROBES.has(r) && !internal(r) && !inDoc.has(r))
      .sort();
    expect(missing).toEqual([]);
  });

  it("never put an internal path in the document", () => {
    expect(documented.map(key).filter(internal)).toEqual([]);
  });

  it("include every operation the document says is implemented", () => {
    const implemented = documented
      .filter(
        (o) => (o.op as { "x-levyrail-status"?: string })["x-levyrail-status"] === "implemented",
      )
      .map(key);
    expect(implemented.length).toBeGreaterThan(3);
    expect(implemented.filter((r) => !routes.has(r)).sort()).toEqual([]);
  });

  it("have no route for a planned operation, except those listed with their reason (review, finding 3)", () => {
    // `POST /v1/actions` left this list with A5a (#755): its delegated body is served, so the
    // operation is `implemented` (planned → implemented is the one change the freeze allows).
    // Empty since the app of the API's own route test (apps/api/test/openapi-routes.test.ts) wires
    // every optional dependency (sign-in, session, API keys, chat links, e-mail checks, sign-in with
    // a provider): a route that needs a wired dependency is `implemented`, not an exception. A
    // `planned` operation that gets a route before its status changes is reported here.
    const EXCEPTIONS = new Map<string, string>();
    const planned = documented
      .filter((o) => (o.op as { "x-levyrail-status"?: string })["x-levyrail-status"] === "planned")
      .map(key);
    expect(planned.filter((r) => routes.has(r) && !EXCEPTIONS.has(r)).sort()).toEqual([]);
    // an exception that stopped being one is removed from the list
    for (const r of EXCEPTIONS.keys()) expect(planned, r).toContain(r);
    expect(routes).toContain("POST /v1/actions");
  });

  it("mark the dashboard's operations as such, and only those (review, finding 2)", () => {
    const audience = documented
      .filter((o) => (o.op as Record<string, unknown>)["x-levyrail-audience"] === "dashboard")
      .map((o) => (o.op as { operationId: string }).operationId)
      .sort();
    expect(audience).toEqual(
      [
        "createApiKey",
        "createConnectorAccount",
        "countConnectorAccountPublicLinks",
        "endSession",
        "exportMonthlyReport",
        "listWebhookEndpoints",
        "createWebhookEndpoint",
        "setWebhookEndpointState",
        "testWebhookEndpoint",
        "listWebhookDeliveries",
        "resendWebhookDelivery",
        "getMonthlyReport",
        "getReportBranding",
        "setReportBranding",
        "getSession",
        "listApiKeys",
        "listWalletLimits",
        "listConnectorAccounts",
        "previewPolicy",
        "requestMagicLink",
        "revokeApiKey",
        "revokeConnectorAccount",
        "setActionPublication",
        "setVerificationPublication",
        "setWalletLimit",
        "verifyMagicLink",
        "verifySignInCode",
        "listAuthProviders",
        "startOAuthSignIn",
        "completeOAuthSignIn",
        "startConnectorOAuth",
        "completeConnectorOAuth",
        // ADR-011c §2: the WooCommerce connect
        "startWoocommerceConnect",
        "receiveWoocommerceKey",
        "completeWoocommerceConnect",
        "connectMailchimp",
        "createChatLink",
        "listChatIdentities",
        "confirmChatIdentity",
        "revokeChatIdentity",
        "getNotificationSettings",
        "setNotificationSettings",
        "createEmailCheck",
        "confirmEmailCheck",
        // ADR-005 §12: the client switch
        "listClients",
        "createClient",
        "switchSessionClient",
        // F2 §6: the Slack installation
        "startSlackInstall",
        "completeSlackInstall",
        "getSlackInstallation",
        "revokeSlackInstallation",
        // §4.17: the first-run checklist
        "getOnboarding",
        // ADR-017 (§6.3b): the members and their roles
        "listMembers",
        "setMemberRole",
        // ADR-022 (§6.6c): the website's public numbers and plan reservations
        "getPublicMetrics",
        "createPlanReservation",
        // ADR-016 (§4.18): each agent's verified rate
        "getAgentVerifiedRates",
        // ADR-034 §3 (§6.6j): confirmations by agency and client
        "createActionConfirmation",
        "createActionConfirmationRequest",
        "createVerificationConfirmation",
        "createVerificationConfirmationRequest",
        "putConfirmationEmail",
        "checkConfirmationEmail",
        "viewConfirmation",
        "confirmConfirmation",
        "listOpenBudget",
        "settleHeldCost",
        "clearBudgetBlock",
      ].sort(),
    );
    // a dashboard operation answers to a session or to no one (a magic link is asked for signed out)
    for (const o of documented.filter(
      (x) => (x.op as Record<string, unknown>)["x-levyrail-audience"] === "dashboard",
    ))
      expect(["session", "none"], key(o)).toContain(
        (o.op as Record<string, string>)["x-levyrail-kind"],
      );
  });
});

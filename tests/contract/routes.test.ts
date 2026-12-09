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
    const EXCEPTIONS = new Map([
      // a route that exists only when its dependency is wired (ADR-005a): the app of the API's own
      // test, which holds the founder-approved rule "a documented path that is not planned is a
      // route", wires none; planned → implemented is free after the freeze
      ...[
        "POST /v1/auth/magic-link",
        "GET /v1/session",
        "DELETE /v1/session",
        "GET /v1/api-keys",
        "POST /v1/api-keys",
        "POST /v1/api-keys/{id}/revoke",
      ].map((r): [string, string] => [r, "the route needs a wired dependency"]),
      // the chat link routes (§4.15) exist only with LEVYRAIL_CHAT_CODE_KEY wired
      ...[
        "POST /v1/chat/links",
        "GET /v1/chat/identities",
        "POST /v1/chat/identities/{id}/confirm",
        "DELETE /v1/chat/identities/{id}",
      ].map((r): [string, string] => [r, "the route needs a wired dependency"]),
      // the e-mail check routes (§4.15) exist only with an e-mail sender wired
      ...["POST /v1/notifications/email-checks", "POST /v1/notifications/email-checks/confirm"].map(
        (r): [string, string] => [r, "the route needs a wired dependency"],
      ),
      // sign-in with a provider (§6.2a) exists only with sign-in and a provider's app wired
      ...["POST /v1/auth/oauth/{provider}/start", "GET /v1/auth/oauth/{provider}/callback"].map(
        (r): [string, string] => [r, "the route needs a wired dependency"],
      ),
    ]);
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
        "endSession",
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
        "setWalletLimit",
        "verifyMagicLink",
        "listAuthProviders",
        "startOAuthSignIn",
        "completeOAuthSignIn",
        "startConnectorOAuth",
        "completeConnectorOAuth",
        "createChatLink",
        "listChatIdentities",
        "confirmChatIdentity",
        "revokeChatIdentity",
        "getNotificationSettings",
        "setNotificationSettings",
        "createEmailCheck",
        "confirmEmailCheck",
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

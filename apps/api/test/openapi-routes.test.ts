// docs/lev-002/api-spec.md §5: the OpenAPI document and the registered routes agree.
import { API_KEY_SCOPES, kekFromBytes } from "@levyrail/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FakeEmailSender } from "../src/auth/email-sender.js";
import { fakeHumanCheck } from "../src/auth/human-check.js";
import { dbBrandingStore } from "../src/db-branding-store.js";
import { dbConnectFlowStore } from "../src/db-connect-flow-store.js";
import { dbWoocommerceConnectStore } from "../src/db-woocommerce-connect-store.js";
import { dbReportExportStore } from "../src/db-report-export-store.js";
import { dbSlackInstallStore } from "../src/db-slack-install-store.js";
import { dbWebhookStore } from "../src/db-webhook-store.js";
import { buildOpenApi, createApp } from "../src/index.js";
import { PEPPER, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Paths = Record<
  string,
  Record<string, { security?: Record<string, string[]>[]; "x-levyrail-status"?: string }>
>;
const paths = () => (buildOpenApi() as { paths: Paths }).paths;

// The sign-in and key routes exist only when their dependencies are wired (ADR-005a; docs/api-spec-v1.md
// §0), and the app of `setupActions` wires none. This app wires them, so a documented path that is
// not planned is a route for them as well (magic link, session, API keys, chat links, e-mail checks,
// sign-in with a provider, the report branding, the client list, the connect buttons, the Slack
// installation).
const webhookStore = () => dbWebhookStore(t.db, kekFromBytes(Buffer.alloc(32, 7)));
const wiredApp = () =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    session: { sessionSecret: "s".repeat(40) },
    auth: {
      authDb: t.db,
      limitDb: t.db,
      humanCheck: fakeHumanCheck(),
      emailSender: new FakeEmailSender(),
      ipHashKey: "k".repeat(32),
      appOrigin: "https://app.example.com",
      verify: { signupsPerIpDay: 5, freeBudgetMicros: 5_000_000n, signInCode: true },
    },
    chat: { codeKey: new Uint8Array(32) },
    emailChecks: { emailSender: new FakeEmailSender(), appOrigin: "https://app.example.com" },
    branding: dbBrandingStore(t.db),
    webhooks: webhookStore(),
    webhookDeliveries: webhookStore(),
    reportExport: dbReportExportStore(t.db),
    clients: {} as never,
    rateLimit: {
      ipHashKey: "k".repeat(32),
      socketAddress: () => "203.0.113.7",
      ipPerMinute: 10,
      keyPerMinute: 10,
    },
    oauthLogin: {
      providers: {
        google: { clientId: "g", clientSecret: "g" },
        github: { clientId: "h", clientSecret: "h" },
      },
    },
    connectOAuth: {
      providers: { notion: { clientId: "n", clientSecret: "n" } },
      flows: dbConnectFlowStore(t.db),
      fetch: () => Promise.reject(new Error("no provider in this test")),
      appOrigin: "https://app.example.com",
    },
    woocommerceConnect: {
      store: dbWoocommerceConnectStore(t.db),
      appOrigin: "https://app.example.com",
    },
    // The Slack installation also needs the connector sealing key (spec §4.15).
    connectors: {
      key: { id: "k1", key: Buffer.alloc(32) },
      get: () => Promise.reject(new Error("no provider in this test")),
    },
    slackInstall: {
      client: { clientId: "slack-id", clientSecret: "slack-secret" },
      store: dbSlackInstallStore(t.db),
      fetch: () => Promise.reject(new Error("no provider in this test")),
      appOrigin: "https://app.example.com",
      seal: () => {
        throw new Error("nothing is sealed in this test");
      },
    },
  });

it("every /v1 route is documented and every documented /v1 path that is not planned is a route", () => {
  const routes = new Set(
    wiredApp()
      .routes.filter((r) => r.method !== "ALL" && r.path.startsWith("/v1/"))
      .map((r) => `${r.method} ${r.path.replace(/:([a-z_]+)/g, "{$1}")}`),
  );
  const operations = Object.entries(paths())
    .filter(([p]) => p.startsWith("/v1/"))
    .flatMap(([p, ops]) =>
      Object.entries(ops).map(([m, op]) => ({
        key: `${m.toUpperCase()} ${p}`,
        planned: op["x-levyrail-status"] === "planned",
      })),
    );
  // A `planned` operation (docs/api-spec-v1.md §0) is promised, not running: it may have no route.
  expect([...routes].filter((r) => !operations.some((o) => o.key === r)).sort()).toEqual([]);
  expect(
    operations
      .filter((o) => !o.planned && !routes.has(o.key))
      .map((o) => o.key)
      .sort(),
  ).toEqual([]);
});

it("an action route refuses a key holding every scope except the documented ones", async () => {
  const RANDOM = "01900000-0000-7000-8000-000000000000";
  const actionRoutes: [string, string, boolean][] = [
    ["/v1/workflows", "/v1/workflows", true],
    ["/v1/actions", "/v1/actions", true],
    ["/v1/actions/{id}/cancel", `/v1/actions/${RANDOM}/cancel`, false],
    ["/v1/approvals/{action_id}/decision", `/v1/approvals/${RANDOM}/decision`, false],
  ];
  for (const [doc, url, agentOnly] of actionRoutes) {
    const documented = (paths()[doc]?.post?.security ?? []).flatMap((s) => s.apiKey ?? []);
    expect(documented.length).toBeGreaterThan(0);
    const rest = API_KEY_SCOPES.filter(
      (s) =>
        !documented.includes(s) &&
        s !== "approvals:decide" &&
        s !== "policies:write" &&
        s !== "kill_switch:write",
    );
    const principal = agentOnly ? { agentId: t.A.agent } : { userId: t.A.user };
    const key = await t.key(t.A.org, rest, principal);
    const r = await call(t.app, "POST", url, key, {}, "k");
    expect([doc, r.status]).toEqual([doc, 403]);
  }
});

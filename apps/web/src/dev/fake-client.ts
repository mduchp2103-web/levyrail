/**
 * Local development only (`pnpm dev` with VITE_LEVYRAIL_FAKE_API=1): an `ApiClient` answered by
 * the in-memory fakes, so the screens can be opened before the API has their routes. main.tsx
 * imports this file only when `import.meta.env.DEV` is true; the production bundle never
 * contains it (test/bundle-fakes.test.ts). Everything shown comes from the sample data below.
 */
import type { SetAnomalySettings } from "../anomaly.js";
import type { ReportBranding, SetReportBranding } from "../branding.js";
import { ApiProblem, type ApiClient } from "../api.js";
import { createFakeAccountApi } from "../fake-account.js";
import { createFakeApi, type FakeAction } from "../fake-api.js";
import { sampleReport } from "./sample-report.js";
import { fakeScreenRoutes } from "./fake-screens.js";
import { ALERTS_A, ALERTS_B, KEY_B, ORG, ORG_B, SAMPLE_SCREENS } from "./sample-orgs.js";
import type { ActionStatus } from "../levyrail-api.js";
import type { ResolveRequest } from "../resolution.js";
import type { NewApiKey, KillSwitchRequest } from "../planned-account.js";
import type { PolicyDocument, PolicyVersion } from "../policy.js";

const USER = { id: "00000000-0000-4000-8000-0000000000aa", display_name: "dev" };
const USER_B = { id: "00000000-0000-4000-8000-0000000000bb", display_name: "dev-b" };
/** The two sample workspaces; the first is signed in unless a test asks for the other. */
export const FAKE_ORGS = [ORG, ORG_B] as const;
const SITE = "00000000-0000-4000-8000-0000000000a1";

function sample(n: number, authorization: string, execution: string, more: Partial<FakeAction>) {
  const action: FakeAction = {
    status: {
      action_id: `00000000-0000-4000-8000-000000000a0${n}`,
      workflow_id: "00000000-0000-4000-8000-0000000000f1",
      type: "cms.publish_post",
      site_id: SITE,
      post_id: String(40 + n),
      status: { authorization, execution, verification: "NOT_CHECKED" },
      snapshot_hash: String(n).repeat(64),
      expires_at: "2099-01-01T00:00:00Z",
      closed_at: null,
    },
    content: { title: `Sample post ${n}`, content: "Sample content.\nSecond line." },
    ...more,
  };
  return action;
}

/** A delegated action whose outcome is unknown: the settle form of api-spec §4.7 shows on it. */
function delegatedUnknown(): FakeAction {
  const action = sample(4, "AUTHORIZED", "UNKNOWN", {
    target: { host: "api.example.test" },
    content: { note: "An action an agent ran with its own token." },
  });
  action.status = {
    ...action.status,
    type: "http.request",
    workflow_id: null,
    site_id: null,
    post_id: null,
    execution_mode: "delegated",
    evidence_level: null,
  } as ActionStatus;
  return action;
}

/** Shown above every screen while the fake answers. */
export const FAKE_NOTICE = "FAKE DATA: local development, nothing here is real.";

type Route = [
  method: string,
  path: RegExp,
  answer: (id: string, body: unknown) => Promise<unknown>,
];

export function createFakeClient(orgId: (typeof FAKE_ORGS)[number] = ORG): ApiClient {
  const actions = createFakeApi(
    [
      {
        session: {
          user: { ...USER, email: "dev@example.test" },
          org: { id: ORG, name: "Sample workspace (fake data)" },
          expires_at: "2099-01-01T00:00:00Z",
          locked: false,
        },
        actions: [
          sample(1, "PENDING", "NOT_STARTED", {}),
          sample(2, "AUTHORIZED", "QUEUED", {}),
          delegatedUnknown(),
          sample(3, "AUTHORIZED", "SUCCEEDED", {
            cost: {
              currency: "USD",
              lines: [
                {
                  kind: "generation",
                  operation_id: "op-1",
                  cost_status: "PENDING",
                  amount: { state: "pending", reserved_micros: "250000" },
                },
              ],
              total: { state: "pending", known_micros: "0" },
            },
          }),
        ],
      },
      {
        session: {
          user: { ...USER_B, email: "dev-b@example.test" },
          org: { id: ORG_B, name: "Second workspace (fake data)" },
          expires_at: "2099-01-01T00:00:00Z",
          locked: false,
        },
        actions: [],
      },
    ],
    { now: () => new Date() },
  );
  const account = createFakeAccountApi(
    [
      {
        orgId: ORG,
        user: USER,
        keys: [],
        dailyLimit: 100,
        usedToday: 3,
        alerts: ALERTS_A,
      },
      {
        orgId: ORG_B,
        user: USER_B,
        keys: [KEY_B],
        dailyLimit: 20,
        usedToday: 17,
        alerts: ALERTS_B,
      },
    ],
    { now: () => new Date() },
  );
  let signedIn: string | null = orgId;
  actions.signInAs(orgId);
  account.signInAs(orgId);

  let policy: PolicyVersion = {
    version: 1,
    document_hash: "0".repeat(64),
    created_at: "2026-12-01T10:00:00.000Z",
    document: {
      schema: "levyrail.policy.v1",
      default: "REQUIRE_APPROVAL",
      rules: [{ id: "no-payments", effect: "DENY", when: { action_type: ["payment.*"] } }],
    },
  };

  // The report branding of the one fake org (api-spec §4.12a): none until it is saved.
  let branding: ReportBranding | null = null;
  const routes: Route[] = [
    ["GET", /^\/v1\/session$/, () => actions.getSession()],
    [
      "DELETE",
      /^\/v1\/session$/,
      async () => {
        await actions.deleteSession();
        account.signInAs(null);
        signedIn = null;
      },
    ],
    ["POST", /^\/v1\/auth\/magic-link$/, () => Promise.resolve({ status: "sent" })],
    ["GET", /^\/v1\/actions$/, (query) => actions.listActions(listQuery(query))],
    ["GET", /^\/v1\/actions\/([^/]+)$/, (id) => actions.getAction(id)],
    ["GET", /^\/v1\/actions\/([^/]+)\/receipt$/, (id) => actions.getActionReceipt(id)],
    [
      "POST",
      /^\/v1\/approvals\/([^/]+)\/decision$/,
      (id, body) =>
        actions.decideApproval(id, body as Parameters<typeof actions.decideApproval>[1]),
    ],
    ["POST", /^\/v1\/actions\/([^/]+)\/cancel$/, (id) => actions.cancelAction(id)],
    [
      "POST",
      /^\/v1\/actions\/([^/]+)\/resolution$/,
      (id, body) => actions.resolveAction(id, body as ResolveRequest),
    ],
    [
      "GET",
      /^\/v1\/api-keys$/,
      (query) => account.listApiKeys(new URLSearchParams(query).get("cursor") ?? undefined),
    ],
    ["POST", /^\/v1\/api-keys$/, (_, body) => account.createApiKey(body as NewApiKey)],
    ["POST", /^\/v1\/api-keys\/([^/]+)\/revoke$/, (id) => account.revokeApiKey(id)],
    ["GET", /^\/v1\/usage$/, () => account.getUsage()],
    ["GET", /^\/v1\/policy$/, () => Promise.resolve(policy)],
    [
      "POST",
      /^\/v1\/policy\/versions$/,
      (_, body) => {
        const document = (body as { document?: PolicyDocument } | undefined)?.document;
        // The real server validates (ADR-008 §2.3); the fake only refuses what it cannot store.
        if (document === undefined || !Array.isArray(document.rules))
          return Promise.reject(
            new ApiProblem({ status: 422, code: "invalid_policy", detail: "rules must be a list" }),
          );
        const version = (policy.version ?? 0) + 1;
        policy = {
          version,
          document_hash: String(version).repeat(64).slice(0, 64),
          created_at: new Date().toISOString(),
          document,
        };
        return Promise.resolve({
          version,
          document_hash: policy.document_hash,
          created_at: policy.created_at,
        });
      },
    ],
    [
      "POST",
      /^\/v1\/policy\/preview$/,
      (_, body) => {
        const document = (body as { document?: PolicyDocument } | undefined)?.document;
        if (document === undefined || !Array.isArray(document.rules))
          return Promise.reject(
            new ApiProblem({ status: 422, code: "invalid_policy", detail: "rules must be a list" }),
          );
        // Two fixed sample actions: the fake does not decide anything, it only shows the shapes.
        const denied = document.rules.some((r) => r.effect === "DENY");
        return Promise.resolve({
          data: [
            {
              action_id: "00000000-0000-4000-8000-0000000000a1",
              type: "payment.send",
              created_at: "2026-12-08T09:00:00.000Z",
              decision_then: "REQUIRE_APPROVAL",
              decision_draft: denied ? "DENY" : "REQUIRE_APPROVAL",
              matched_rule_ids: denied ? ["fake-rule"] : [],
            },
          ],
          totals: [
            { then: "REQUIRE_APPROVAL", draft: denied ? "DENY" : "REQUIRE_APPROVAL", count: 1 },
          ],
          require_approval_net: denied ? -1 : 0,
          more: false,
        });
      },
    ],
    ["GET", /^\/v1\/kill-switch$/, () => account.getKillSwitch()],
    ["GET", /^\/v1\/anomaly\/alerts$/, () => account.listAnomalyAlerts()],
    ["GET", /^\/v1\/anomaly\/settings$/, () => account.getAnomalySettings()],
    [
      "PUT",
      /^\/v1\/anomaly\/settings$/,
      (_, body) => account.setAnomalySettings(body as SetAnomalySettings),
    ],
    ...fakeScreenRoutes(
      SAMPLE_SCREENS,
      () => signedIn,
      () => new Date(),
    ),
    ["POST", /^\/v1\/kill-switch$/, (_, body) => account.setKillSwitch(body as KillSwitchRequest)],
    [
      "GET",
      /^\/v1\/report$/,
      (query) =>
        Promise.resolve(
          sampleReport(
            new URLSearchParams(query).get("month") ?? new Date().toISOString().slice(0, 7),
            new Date(),
          ),
        ),
    ],
    [
      "GET",
      /^\/v1\/report\/branding$/,
      () => Promise.resolve({ branding: structuredClone(branding) }),
    ],
    [
      "PUT",
      /^\/v1\/report\/branding$/,
      (_, body) => {
        branding = { ...(body as SetReportBranding), updated_at: new Date().toISOString() };
        return Promise.resolve(structuredClone(branding));
      },
    ],
  ];

  return {
    // One fake session, so there is no earlier tenant whose answers would have to be discarded.
    resetScope: () => undefined,
    // async: a malformed path is a rejected promise, as with the real client.
    request: async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const [pathname = "", query = ""] = path.split("?", 2);
      for (const [m, pattern, answer] of routes) {
        const match = m === method ? pattern.exec(pathname) : null;
        // Only a path segment is decoded here; the query is parsed once, by the route.
        if (match !== null)
          return (await answer(
            match[1] === undefined ? query : decodeURIComponent(match[1]),
            body,
          )) as T;
      }
      // Not the API's generic 404: this route is simply not in the fake.
      throw new ApiProblem({ status: 501, code: "fake_not_implemented" });
    },
  };
}

function listQuery(query: string) {
  const q = new URLSearchParams(query);
  const limit = q.get("limit");
  return {
    ...Object.fromEntries(q),
    ...(limit === null ? {} : { limit: Number(limit) }),
  };
}

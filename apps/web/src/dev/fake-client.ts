/**
 * Local development only (`pnpm dev` with VITE_LEVYRAIL_FAKE_API=1): an `ApiClient` answered by
 * the in-memory fakes, so the screens can be opened before the API has their routes. main.tsx
 * imports this file only when `import.meta.env.DEV` is true; the production bundle never
 * contains it (test/bundle-fakes.test.ts). Everything shown comes from the sample data below.
 */
import type { SetAnomalySettings } from "../anomaly.js";
import { ApiProblem, type ApiClient } from "../api.js";
import { createFakeAccountApi } from "../fake-account.js";
import { createFakeApi, type FakeAction } from "../fake-api.js";
import { sampleReport, sampleReportB } from "./sample-report.js";
import { fakePolicyRoutes } from "./fake-policy.js";
import { fakeScreenRoutes } from "./fake-screens.js";
import {
  ALERTS_A,
  ALERTS_B,
  KEY_B,
  ORG,
  ORG_B,
  SAMPLE_POLICY,
  SAMPLE_SCREENS,
} from "./sample-orgs.js";
import type { ActionStatus } from "../levyrail-api.js";
import type { ResolveRequest } from "../resolution.js";
import { MIN_FINISHED } from "../verified-rate.js";
import type { NewApiKey, KillSwitchRequest } from "../planned-account.js";
import {
  GALLERY_EXPIRES,
  GALLERY_USER,
  GALLERY_WORKSPACE,
  galleryActions,
  galleryBudget,
} from "./gallery-set.js";

const USER = { id: "00000000-0000-4000-8000-0000000000aa", display_name: "dev" };
const USER_B = { id: "00000000-0000-4000-8000-0000000000bb", display_name: "dev-b" };
/** The two sample workspaces; the first is signed in unless a test asks for the other. */
export const FAKE_ORGS = [ORG, ORG_B] as const;
const SITE = "00000000-0000-4000-8000-0000000000a1";

function sample(
  n: number,
  authorization: ActionStatus["status"]["authorization"],
  execution: ActionStatus["status"]["execution"],
  more: Partial<FakeAction>,
) {
  const action: FakeAction = {
    status: {
      action_id: `00000000-0000-4000-8000-000000000a0${n}`,
      workflow_id: "00000000-0000-4000-8000-0000000000f1",
      type: "cms.publish_post",
      execution_mode: "managed",
      sandbox: false,
      evidence_level: null,
      site_id: SITE,
      post_id: String(40 + n),
      status: { authorization, execution, verification: "NOT_CHECKED" },
      snapshot_hash: String(n).repeat(64),
      expires_at: "2099-01-01T00:00:00Z",
      closed_at: null,
      undoes: null,
      undo: null,
      undone_by: null,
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
  };
  return action;
}

/** Shown above every screen while the fake answers. */
export const FAKE_NOTICE = "FAKE DATA: local development, nothing here is real.";

type Route = [
  method: string,
  path: RegExp,
  answer: (id: string, body: unknown) => Promise<unknown>,
];

/**
 * Which sample data answers: the default set, or the gallery set for the launch images
 * (`VITE_LEVYRAIL_FAKE_SET=gallery`, gallery-set.ts). Only the first workspace changes.
 */
export type FakeSet = "default" | "gallery";

export function createFakeClient(
  orgId: (typeof FAKE_ORGS)[number] = ORG,
  set: FakeSet = "default",
): ApiClient {
  const gallery = set === "gallery";
  const actions = createFakeApi(
    [
      {
        session: gallery
          ? {
              user: { ...GALLERY_USER, email: "maya@northwind-studio.example.test" },
              org: { id: ORG, name: GALLERY_WORKSPACE },
              expires_at: GALLERY_EXPIRES,
              locked: false,
            }
          : {
              user: { ...USER, email: "dev@example.test" },
              org: { id: ORG, name: "Sample workspace (fake data)" },
              expires_at: "2099-01-01T00:00:00Z",
              locked: false,
            },
        actions: gallery
          ? galleryActions()
          : [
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
    // The providers the real API switches on by configuration (ADR-011 §2.6): both, in the fake.
    ["GET", /^\/v1\/auth\/providers$/, () => Promise.resolve({ providers: ["google", "github"] })],
    ["GET", /^\/v1\/actions$/, (query) => actions.listActions(listQuery(query))],
    // §4.18: the Overview's two rate cards read this; without it the demo opens on two "could
    // not be read" cards (walk 7, finding 1). One agent per workspace, counts that add up.
    [
      "GET",
      /^\/v1\/agents\/verified-rate$/,
      (query) =>
        signedIn === null
          ? Promise.reject(new ApiProblem({ status: 401, code: "unauthorized" }))
          : Promise.resolve(fakeRates(signedIn, query, gallery)),
    ],
    // §6.6: the Connections page lists the workspace's linked accounts; without this the demo shows
    // "Could not load the connectors" (walk 9, finding 10). One Notion account per workspace.
    [
      "GET",
      /^\/v1\/connectors\/accounts$/,
      () =>
        signedIn === null
          ? Promise.reject(new ApiProblem({ status: 401, code: "unauthorized" }))
          : Promise.resolve({ data: [fakeAccount(signedIn)], more: false }),
    ],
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
    // The fake keeps no onboarding read: it answers as an API from before spec §4.17, so the setup
    // checklist shows its own reads (fallback A) on the fake data.
    [
      "GET",
      /^\/v1\/onboarding$/,
      () => Promise.reject(new ApiProblem({ status: 404, code: "not_found" })),
    ],
    ...fakePolicyRoutes(
      SAMPLE_POLICY,
      () => signedIn,
      () => new Date(),
    ),
    ["GET", /^\/v1\/kill-switch$/, () => account.getKillSwitch()],
    ["GET", /^\/v1\/anomaly\/alerts$/, () => account.listAnomalyAlerts()],
    ["GET", /^\/v1\/anomaly\/settings$/, () => account.getAnomalySettings()],
    [
      "PUT",
      /^\/v1\/anomaly\/settings$/,
      (_, body) => account.setAnomalySettings(body as SetAnomalySettings),
    ],
    ...fakeScreenRoutes(
      gallery
        ? SAMPLE_SCREENS.map((o) =>
            o.orgId === ORG ? { ...o, budget: galleryBudget(o.budget) } : o,
          )
        : SAMPLE_SCREENS,
      () => signedIn,
      () => new Date(),
    ),
    ["POST", /^\/v1\/kill-switch$/, (_, body) => account.setKillSwitch(body as KillSwitchRequest)],
    [
      "GET",
      /^\/v1\/report$/,
      (query) => {
        // The workspace comes from the session only; signed out, the API answers 401.
        if (signedIn === null)
          return Promise.reject(new ApiProblem({ status: 401, code: "unauthorized" }));
        const month =
          new URLSearchParams(query).get("month") ?? new Date().toISOString().slice(0, 7);
        return Promise.resolve(
          (signedIn === ORG_B ? sampleReportB : sampleReport)(month, new Date()),
        );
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

/** A linked account of the workspace: its own id and label, so two workspaces never share one. */
function fakeAccount(org: string) {
  const b = org === ORG_B;
  return {
    id: b ? "00000000-0000-4000-8000-00000000c0b1" : "00000000-0000-4000-8000-00000000c0a1",
    provider: "notion",
    label: b ? "Globex notes" : "Acme notes",
    host: null,
    created_at: "2026-12-01T10:00:00Z",
    revoked_at: null,
  };
}

/**
 * A verified-rate answer (§4.18) for the window asked. The day of `since` picks one row of the
 * workspace's week, so the Overview's 7-day sparklines show a trend rather than a flat line (C12,
 * ops #5 8062778384 nit 4). Each row is [proposed, finished, verified]; the two workspaces differ.
 */
const WEEK: Readonly<Record<"a" | "b", readonly (readonly [number, number, number])[]>> = {
  a: [
    [6, 5, 3],
    [8, 7, 5],
    [7, 6, 5],
    [10, 8, 6],
    [12, 10, 9],
    [9, 8, 7],
    [14, 12, 11],
  ],
  b: [
    [6, 5, 4],
    [7, 5, 3],
    [8, 6, 4],
    [7, 6, 5],
    [9, 7, 5],
    [10, 8, 7],
    [8, 7, 6],
  ],
};

function fakeRates(org: string, query: string, gallery = false) {
  const q = new URLSearchParams(query);
  const since = Date.parse(q.get("since") ?? "");
  const until = Date.parse(q.get("until") ?? "");
  // Only a one-day window (the Overview's sparklines ask seven of them) reads a row of the week;
  // any other window keeps the earlier answer: 10 proposed, 8 finished, 6 verified.
  const oneDay = !Number.isNaN(since) && until > since && until - since <= 86_400_000;
  const row = oneDay
    ? WEEK[org === ORG_B ? "b" : "a"][Math.floor(since / 86_400_000) % 7]
    : undefined;
  const [proposed, finished, verified] = row ?? [10, 8, 6];
  // Of the finished actions that are not verified, one failed its check and the rest are unknown.
  const failed = finished > verified ? 1 : 0;
  const counts = {
    denied_by_policy: 0,
    rejected: 0,
    invalidated: 0,
    lapsed: 0,
    pending: proposed - finished,
    execution_failed: 0,
    unknown: finished - verified - failed,
    verification_failed: failed,
    verified,
    not_checked: 0,
  };
  const agent = (id: string, name: string, [p, f, v]: readonly [number, number, number]) => {
    const failedHere = f > v ? 1 : 0;
    return {
      agent_id: id,
      agent_name: name,
      proposed: p,
      sandbox: 0,
      finished: f,
      verified_rate_bp: f < MIN_FINISHED ? null : Math.floor((v * 10_000) / f),
      ...counts,
      pending: p - f,
      unknown: f - v - failedHere,
      verification_failed: failedHere,
      verified: v,
    };
  };
  // The gallery workspace has three agents (C12's re-shoot, ops #5 8114806430); the third has too
  // few finished actions for a rate. Each agent's counts add up on their own.
  const more =
    gallery && org === ORG
      ? [
          agent(`${org}-agent-newsletter`, "Newsletter agent", [7, 6, 5]),
          agent(`${org}-agent-catalog`, "Catalog agent", [3, 2, 2]),
        ]
      : [];
  return {
    window: { since: q.get("since") ?? "", until: q.get("until") ?? "" },
    agents: [agent(`${org}-agent`, "Publishing agent", [proposed, finished, verified]), ...more],
  };
}

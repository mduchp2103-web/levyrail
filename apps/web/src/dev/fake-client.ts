/**
 * Local development only (`pnpm dev` with VITE_LEVYRAIL_FAKE_API=1): an `ApiClient` answered by
 * the in-memory fakes, so the screens can be opened before the API has their routes. main.tsx
 * imports this file only when `import.meta.env.DEV` is true; the production bundle never
 * contains it (test/bundle-fakes.test.ts). Everything shown comes from the sample data below.
 */
import { ApiProblem, type ApiClient } from "../api.js";
import { createFakeAccountApi } from "../fake-account.js";
import { createFakeApi, type FakeAction } from "../fake-api.js";
import type { NewApiKey, KillSwitchRequest } from "../planned-account.js";

const ORG = "00000000-0000-4000-8000-00000000000a";
const USER = { id: "00000000-0000-4000-8000-0000000000aa", display_name: "dev" };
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

/** Shown above every screen while the fake answers. */
export const FAKE_NOTICE = "FAKE DATA: local development, nothing here is real.";

type Route = [
  method: string,
  path: RegExp,
  answer: (id: string, body: unknown) => Promise<unknown>,
];

export function createFakeClient(): ApiClient {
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
    ],
    { now: () => new Date() },
  );
  const account = createFakeAccountApi(
    [{ orgId: ORG, user: USER, keys: [], dailyLimit: 100, usedToday: 3 }],
    { now: () => new Date() },
  );
  actions.signInAs(ORG);
  account.signInAs(ORG);

  const routes: Route[] = [
    ["GET", /^\/v1\/session$/, () => actions.getSession()],
    [
      "DELETE",
      /^\/v1\/session$/,
      async () => {
        await actions.deleteSession();
        account.signInAs(null);
      },
    ],
    ["POST", /^\/v1\/auth\/magic-link$/, () => Promise.resolve({ status: "sent" })],
    ["GET", /^\/v1\/actions(\?.*)?$/, (query) => actions.listActions(listQuery(query))],
    ["GET", /^\/v1\/actions\/([^/]+)$/, (id) => actions.getAction(id)],
    ["GET", /^\/v1\/actions\/([^/]+)\/receipt$/, (id) => actions.getActionReceipt(id)],
    [
      "POST",
      /^\/v1\/approvals\/([^/]+)\/decision$/,
      (id, body) =>
        actions.decideApproval(id, body as Parameters<typeof actions.decideApproval>[1]),
    ],
    ["GET", /^\/v1\/api-keys$/, () => account.listApiKeys()],
    ["POST", /^\/v1\/api-keys$/, (_, body) => account.createApiKey(body as NewApiKey)],
    ["POST", /^\/v1\/api-keys\/([^/]+)\/revoke$/, (id) => account.revokeApiKey(id)],
    ["GET", /^\/v1\/usage$/, () => account.getUsage()],
    ["GET", /^\/v1\/kill-switch$/, () => account.getKillSwitch()],
    ["POST", /^\/v1\/kill-switch$/, (_, body) => account.setKillSwitch(body as KillSwitchRequest)],
  ];

  return {
    resetScope: () => undefined,
    request: <T>(method: string, path: string, body?: unknown): Promise<T> => {
      for (const [m, pattern, answer] of routes) {
        const match = m === method ? pattern.exec(path) : null;
        if (match !== null) return answer(decodeURIComponent(match[1] ?? ""), body) as Promise<T>;
      }
      return Promise.reject(new ApiProblem({ status: 404, code: "not_found" }));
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

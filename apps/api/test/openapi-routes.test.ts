// docs/lev-002/api-spec.md §5: the OpenAPI document and the registered routes agree.
import { API_KEY_SCOPES } from "@levyrail/db";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildOpenApi } from "../src/index.js";
import { call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Paths = Record<string, Record<string, { security?: Record<string, string[]>[] }>>;
const paths = () => (buildOpenApi() as { paths: Paths }).paths;

it("every /v1 route is documented and every documented /v1 path is a route", () => {
  const routes = new Set(
    t.app.routes
      .filter((r) => r.method !== "ALL" && r.path.startsWith("/v1/"))
      .map((r) => `${r.method} ${r.path.replace(/:([a-z_]+)/g, "{$1}")}`),
  );
  const documented = new Set(
    Object.entries(paths())
      .filter(([p]) => p.startsWith("/v1/"))
      .flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`)),
  );
  expect([...routes].sort()).toEqual([...documented].sort());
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

// #237 item 2 (decision of 3/12, #278): an API with no CMS reader configured cannot make a
// managed `cms.publish_post` proposal. That is not a CMS outage: the answer is the existing
// `403 execution_mode_not_allowed` (not retryable) and it names the delegated mode, instead of a
// retryable `502 cms_unavailable`. A reader that is configured and fails stays 502.
import { afterEach, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { HOUR, PEPPER, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

const body = (workflowId: string) => ({
  workflow_id: workflowId,
  title: "Title",
  content: "Body",
  expires_at: new Date(T0.getTime() + HOUR).toISOString(),
});
const rows = async (table: "actions" | "action_events" | "outbox_events") =>
  Number((await t.client.query<{ n: string }>(`select count(*) as n from ${table}`)).rows[0]?.n);

it("no reader configured: both tenants, on each site, get 403 execution_mode_not_allowed and nothing is written", async () => {
  const app = createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    now: () => T0,
  });
  let n = 0;
  for (const tenant of [t.A, t.B])
    for (const site of new Set(tenant.sites)) {
      const key = await t.agentKey(tenant);
      const made = await call(app, "POST", "/v1/workflows", key, { site_id: site }, `w${++n}`);
      const w = (await made.json()) as { workflow_id: string };
      const before = [
        await rows("actions"),
        await rows("action_events"),
        await rows("outbox_events"),
      ];
      const res = await call(app, "POST", "/v1/actions", key, body(w.workflow_id), `p${n}`);
      expect(res.status).toBe(403);
      expect(res.headers.get("content-type")).toBe("application/problem+json");
      expect(await res.json()).toMatchObject({
        code: "execution_mode_not_allowed",
        status: 403,
        retryable: false,
        detail: 'Managed CMS proposals are not available yet; send execution_mode "delegated".',
      });
      expect([
        await rows("actions"),
        await rows("action_events"),
        await rows("outbox_events"),
      ]).toEqual(before);
    }
  expect(n).toBeGreaterThanOrEqual(2);
});

it("a configured reader that fails is still 502 cms_unavailable", async () => {
  t.cms.fail = true;
  const key = await t.agentKey(t.B);
  const made = await call(t.app, "POST", "/v1/workflows", key, { site_id: t.B.sites[0] }, "w1");
  const w = (await made.json()) as { workflow_id: string };
  const res = await call(t.app, "POST", "/v1/actions", key, body(w.workflow_id), "p1");
  expect([res.status, ((await res.json()) as { code: string }).code]).toEqual([
    502,
    "cms_unavailable",
  ]);
});

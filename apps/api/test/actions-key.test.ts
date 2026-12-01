// LEV-012 A6 (issue #453): the key that proposed an action is stored from the credential, so a
// kill switch of the key can stop its work. Two tenants (A, B), two agents in A.
import { actions, apiKeys } from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const idOf = async (key: string) => {
  const prefix = /^(lr_(?:test|live)_[0-9a-z]{8})_/.exec(key)?.[1] ?? "";
  const [row] = await t.db
    .select({ id: apiKeys.id })
    .from(apiKeys)
    .where(eq(apiKeys.prefix, prefix));
  if (row === undefined) throw new Error("no key row");
  return row.id;
};
async function propose(o: Org, key: string, tag: string) {
  const w = (await (
    await call(t.app, "POST", "/v1/workflows", key, { site_id: o.sites[0] }, `w-${tag}`)
  ).json()) as { workflow_id: string };
  const res = await call(
    t.app,
    "POST",
    "/v1/actions",
    key,
    {
      workflow_id: w.workflow_id,
      title: "Title",
      content: "Body",
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    },
    `a-${tag}`,
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { action_id: string }).action_id;
}
const keyOf = async (id: string) =>
  (await t.db.select({ k: actions.apiKeyId }).from(actions).where(eq(actions.id, id)))[0]?.k;

it("each action stores the key that proposed it, from the credential: two keys of one agent, and another tenant's", async () => {
  // Two keys of the same agent: a route that stored "the agent's key" from a lookup would confuse them.
  const [a1, a1b, a2, b1] = [
    await t.agentKey(t.A),
    await t.agentKey(t.A),
    await t.agentKey(t.A, t.A.agent2),
    await t.agentKey(t.B),
  ];
  const ids = [
    await propose(t.A, a1, "1"),
    await propose(t.A, a1b, "2"),
    await propose(t.A, a2, "3"),
    await propose(t.B, b1, "4"),
  ];
  const stored = await Promise.all(ids.map((id) => keyOf(id)));
  expect(stored).toEqual(await Promise.all([a1, a1b, a2, b1].map((k) => idOf(k))));
  expect(new Set(stored).size).toBe(4);
});

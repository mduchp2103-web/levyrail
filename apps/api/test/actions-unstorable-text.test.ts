// W2-1, W2-2 over HTTP: text the database or the hash cannot take, and a cost bound that is no amount,
// are a refusal that is not retryable, never a 500; nothing is stored. Two tenants.
import { actions } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeAll(async () => {
  t = await setupActions();
});
afterAll(async () => {
  await t.client.close();
});
const refused = async (r: Response) => {
  const p = (await r.json()) as { code: string; retryable: boolean };
  return [r.status, p.code, p.retryable];
};

it("a managed proposal with a NUL or a lone surrogate, in each tenant", async () => {
  for (const [name, o] of [
    ["a", t.A],
    ["b", t.B],
  ] as const) {
    const key = await t.agentKey(o);
    const w = (await (
      await call(t.app, "POST", "/v1/workflows", key, { site_id: o.sites[0] }, `w-${name}`)
    ).json()) as { workflow_id: string };
    const propose = (over: object, idem: string) =>
      call(
        t.app,
        "POST",
        "/v1/actions",
        key,
        {
          workflow_id: w.workflow_id,
          title: "Title",
          content: "Body",
          expires_at: new Date(T0.getTime() + HOUR).toISOString(),
          ...over,
        },
        idem,
      );
    for (const field of ["title", "content"])
      for (const [i, bad] of ["a\u0000b", "a\ud800b"].entries())
        expect(
          await refused(await propose({ [field]: bad }, `${name}-${field}-${String(i)}`)),
        ).toEqual([400, "validation_failed", false]);
    expect(
      (await t.db.select({ id: actions.id, org: actions.orgId }).from(actions)).filter(
        (x) => x.org === o.org,
      ),
    ).toEqual([]);
    // the same key of a refused call is free: the corrected proposal takes it
    expect((await propose({}, `${name}-title-0`)).status).toBe(201);
  }
});

it("a policy whose cost bound is no amount, in each tenant", async () => {
  const document = {
    schema: "levyrail.policy.v1",
    default: "DENY",
    rules: [
      {
        id: "a",
        effect: "ALLOW",
        when: { estimated_cost: { currency: "USD", lte_micros: "x", gte_micros: "1" } },
      },
    ],
  };
  for (const o of [t.A, t.B]) {
    const key = await t.key(o.org, ["policies:write"], { userId: o.user });
    for (const [method, path, body] of [
      ["POST", "/v1/policy/versions", { document }],
      ["PUT", "/v1/policy", { if_version: null, document }],
      ["POST", "/v1/policy/preview", { document, period_days: 7 }],
    ] as const)
      expect(await refused(await call(t.app, method, path, key, body))).toEqual([
        422,
        "invalid_policy",
        false,
      ]);
  }
});

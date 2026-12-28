// ADR-001 §7, ADR-006 §2.8: a proposal with more than 64 combining marks in a row is refused at
// once, on every route that takes a long text, and writes nothing. Two tenants.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actions, budgets } from "@levyrail/db";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeAll(async () => {
  t = await setupActions();
  for (const o of [t.A, t.B])
    await t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: 5_000_000n });
});
afterAll(async () => {
  await t.client.close();
});

const marks = (n: number) => `a${"\u0300\u0316".repeat(n / 2)}`;
const expires_at = new Date(T0.getTime() + HOUR).toISOString();
const generic = (over: object, summary = "s") => ({
  type: "http.request",
  payload: { method: "GET", url: "https://a.example", summary, ...over },
  estimate: { amount_micros: "0", currency: "USD" },
  expires_at,
});

describe.each(["A", "B"] as const)("a long run of combining marks (org %s)", (name) => {
  it("is refused at once and writes nothing; a run of 64 is taken", async () => {
    const org = t[name];
    const key = await t.agentKey(org);
    const opened = await call(t.app, "POST", "/v1/workflows", key, { site_id: org.sites[0] }, "w");
    const { workflow_id } = (await opened.json()) as { workflow_id: string };
    const managed = { workflow_id, title: "T", content: "C", expires_at };
    const before = (await t.db.select().from(actions)).length;
    let i = 0;
    const send = (body: object) => call(t.app, "POST", "/v1/actions", key, body, `m${String(++i)}`);

    for (const [body, status, code] of [
      [{ ...managed, content: marks(100_000) }, 400, "validation_failed"],
      [{ ...managed, content: marks(250_000) }, 400, "validation_failed"],
      [{ ...managed, title: marks(250_000) }, 400, "validation_failed"],
      [generic({}, marks(250_000)), 422, "invalid_payload"],
      [generic({ [marks(250_000)]: 1 }), 422, "invalid_payload"],
    ] as const) {
      const from = performance.now();
      const res = await send(body);
      expect(performance.now() - from).toBeLessThan(2_000); // some 12 s before
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ code });
    }
    expect(await t.db.select().from(actions)).toHaveLength(before);

    expect((await send({ ...managed, content: marks(64) })).status).toBe(201);
    expect((await send(generic({}, marks(64)))).status).toBe(201);
    const reason = await call(
      t.app,
      "POST",
      `/v1/actions/${workflow_id}/cancel`,
      key,
      { reason: marks(100) },
      "c",
    );
    expect(reason.status).toBe(400);
  });
});

// LEV-012 A6 (docs/api-spec-v1.md §4.6; ADR-008 §2.5): `POST /v1/actions` under a kill switch is
// `403 kill_switch_active` with a `scope` member and no reason, and nothing is written. PGlite,
// all migrations. Tenants A and B (two sites each), two agent keys in A.
import { Problem } from "@levyrail/contracts";
import { actions, apiKeys, setKillSwitch } from "@levyrail/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOUR, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const REASON = "maintenance window for the migration of acme";
const keyId = async (key: string) => {
  const prefix = /^(lr_(?:test|live)_[0-9a-z]{8})_/.exec(key)?.[1] ?? "";
  const [row] = await t.db
    .select({ id: apiKeys.id })
    .from(apiKeys)
    .where(eq(apiKeys.prefix, prefix));
  if (row === undefined) throw new Error("no key row");
  return row.id;
};
const turn = (o: Org, state: "on" | "off", apiKey: string | null = null) =>
  setKillSwitch(t.db, o.org, {
    userId: o.user,
    scope: apiKey === null ? "org" : "api_key",
    apiKeyId: apiKey,
    state,
    reason: REASON,
  });
/** A proposal by `key`, in a new workflow of site 0 of `o`. */
async function propose(o: Org, key: string, idem: string) {
  const w = (await (
    await call(t.app, "POST", "/v1/workflows", key, { site_id: o.sites[0] }, `w-${idem}`)
  ).json()) as { workflow_id: string };
  return call(
    t.app,
    "POST",
    "/v1/actions",
    key,
    {
      workflow_id: w.workflow_id,
      title: "Title",
      content: idem,
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    },
    idem,
  );
}
const count = async () => (await t.db.select().from(actions)).length;

describe("a proposal under a kill switch", () => {
  it("the org switch is 403 kill_switch_active with scope org and no reason; the other tenant is not covered", async () => {
    const a = await t.agentKey(t.A);
    const b = await t.agentKey(t.B);
    await turn(t.A, "on");
    const res = await propose(t.A, a, "p1");
    expect(res.status).toBe(403);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const text = await res.text();
    expect(text.includes(REASON)).toBe(false);
    const body = Problem.parse(JSON.parse(text));
    expect(body).toMatchObject({ code: "kill_switch_active", status: 403, retryable: false });
    expect(body.scope).toBe("org");
    expect(await count()).toBe(0);
    expect((await propose(t.B, b, "p2")).status).toBe(201);
    await turn(t.A, "off");
    expect((await propose(t.A, a, "p3")).status).toBe(201);
  });

  it("a key switch refuses that key only, with scope api_key", async () => {
    const a1 = await t.agentKey(t.A);
    const a2 = await t.agentKey(t.A);
    await turn(t.A, "on", await keyId(a1));
    const res = await propose(t.A, a1, "k1");
    expect(res.status).toBe(403);
    expect(Problem.parse(await res.json())).toMatchObject({
      code: "kill_switch_active",
      scope: "api_key",
    });
    expect((await propose(t.A, a2, "k2")).status).toBe(201);
  });

  it("the agency above covers nothing of its client, and the client's switch nothing of the agency (review, nit 4)", async () => {
    const a = await t.agentKey(t.A);
    await turn(t.P, "on");
    expect((await propose(t.A, a, "ag1")).status).toBe(201);
    await turn(t.P, "off");
    await turn(t.A, "on");
    const p = await t.agentKey(t.P);
    expect((await propose(t.P, p, "ag2")).status).toBe(201);
    expect((await propose(t.A, a, "ag3")).status).toBe(403);
  });

  it("a replay of a proposal made before the switch is still its stored answer", async () => {
    const a = await t.agentKey(t.A);
    const first = await propose(t.A, a, "same");
    expect(first.status).toBe(201);
    await turn(t.A, "on");
    // The same request again: not a new proposal.
    const w = (await t.db.select().from(actions))[0]?.workflowId ?? "";
    const again = await call(
      t.app,
      "POST",
      "/v1/actions",
      a,
      {
        workflow_id: w,
        title: "Title",
        content: "same",
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      "same",
    );
    expect(again.status).toBe(200);
  });

  it("the contract: `scope` is one of three and only on a kill_switch_active", () => {
    // The strict contract refuses a scope that is not one of the three, and a scope on any other code.
    const base = {
      type: "https://levyrail.com/problems/kill_switch_active",
      title: "x",
      status: 403,
      code: "kill_switch_active",
      retryable: false,
    };
    expect(Problem.safeParse({ ...base, scope: "org" }).success).toBe(true);
    expect(Problem.safeParse({ ...base, scope: "everything" }).success).toBe(false);
    expect(Problem.safeParse({ ...base }).success).toBe(true);
    expect(
      Problem.safeParse({ ...base, code: "not_found", status: 404, scope: "org" }).success,
    ).toBe(false);
  });
});

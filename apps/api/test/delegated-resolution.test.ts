// LEV-012 A5d (docs/api-spec-v1.md §4.7; ADR-007 §2.4): `POST /v1/actions/{id}/resolution`. A person
// of the action's own org settles an UNKNOWN execution: `confirmed_not_written` (FAILED) or, for a
// delegated action only, `confirmed_executed` (SUCCEEDED); the evidence is the operator's word, never
// `verified`, and the cost is not touched. PGlite, all migrations. Tenants A and B, a human each.
import {
  actionEvents,
  actions,
  budgets,
  costReservations,
  insertPolicyVersion,
  transition,
  withOrg,
} from "@levyrail/db";
import { loadTokenKeys } from "@levyrail/actions-core";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { HOUR, PEPPER, T0, call, setupActions } from "./actions-harness.js";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const KEYS = loadTokenKeys({
  LEVYRAIL_TOKEN_KEYS: `k1=${Buffer.alloc(32, 1).toString("base64url")}`,
  LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
});
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const app = () =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    now: () => T0,
    tokenKeys: KEYS,
  });
const setup = async (o: Org) => {
  await t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: 1_000_000n });
  await withOrg(t.db, o.org, (tx) =>
    insertPolicyVersion(tx, {
      orgId: o.org,
      document: {
        schema: "levyrail.policy.v1",
        default: "REQUIRE_APPROVAL",
        rules: [{ id: "allow-custom", effect: "ALLOW", when: { action_type: ["custom.*"] } }],
      },
      documentHash: "a".repeat(64),
      createdByUserId: o.user,
    }),
  );
};

/** A delegated action of `o` whose execution is UNKNOWN: the agent reported `unknown`. */
async function unknownAction(o: Org, idem: string) {
  const a = app();
  const key = await t.agentKey(o);
  const p = await json(
    await call(
      a,
      "POST",
      "/v1/actions",
      key,
      {
        type: "custom.send_note",
        payload: { text: idem },
        estimate: { amount_micros: "250000", currency: "USD" },
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      idem,
    ),
  );
  const id = String(p.action_id);
  const tk = await json(
    await call(a, "POST", `/v1/actions/${id}/execution-token`, key, {}, `tok-${idem}`),
  );
  const r = await call(
    a,
    "POST",
    `/v1/actions/${id}/result`,
    key,
    { execution_token: tk.execution_token, outcome: "unknown", cost: { state: "unknown" } },
    `res-${idem}`,
  );
  expect(r.status).toBe(201);
  return id;
}
const resolve = async (o: Org, id: string, body: Record<string, unknown>, key?: string) =>
  call(app(), "POST", `/v1/actions/${id}/resolution`, key ?? (await t.humanKey(o)), body);
const NOTE = "Seen in the customer's own system on the 4th.";
const statusOf = async (id: string) =>
  (await t.db.select().from(actions).where(eq(actions.id, id)))[0]?.executionStatus;

describe("settling an UNKNOWN execution", () => {
  it("confirmed_executed: 200 SUCCEEDED, self_reported; the event names the person and the note; the hold stays pending", async () => {
    await setup(t.A);
    const id = await unknownAction(t.A, "p1");
    expect(await statusOf(id)).toBe("UNKNOWN");
    const r = await resolve(t.A, id, { resolution: "confirmed_executed", note: NOTE });
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({
      action_id: id,
      execution_status: "SUCCEEDED",
      evidence_level: "self_reported",
    });
    const ev = (
      await t.db
        .select()
        .from(actionEvents)
        .where(and(eq(actionEvents.actionId, id), eq(actionEvents.axis, "execution")))
    ).find((e) => e.source === "operator");
    expect(ev).toMatchObject({
      fromStatus: "UNKNOWN",
      toStatus: "SUCCEEDED",
      actorKind: "user",
      actorId: t.A.user,
      reason: "confirmed_executed",
    });
    expect((ev?.data as { note?: string }).note).toBe(NOTE);
    // A resolution never changes the cost (spec §4.7).
    expect((await t.db.select().from(costReservations))[0]?.status).toBe("PENDING");
  });

  it("confirmed_not_written: 200 FAILED, self_reported", async () => {
    await setup(t.A);
    const id = await unknownAction(t.A, "p1");
    const r = await resolve(t.A, id, { resolution: "confirmed_not_written", note: NOTE });
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({
      action_id: id,
      execution_status: "FAILED",
      evidence_level: "self_reported",
    });
    expect(await statusOf(id)).toBe("FAILED");
  });

  it("the same resolution again is the stored 200; the other one is 409 not_unknown; so is an action that is not UNKNOWN", async () => {
    await setup(t.A);
    const id = await unknownAction(t.A, "p1");
    const first = await json(
      await resolve(t.A, id, { resolution: "confirmed_executed", note: NOTE }),
    );
    const again = await resolve(t.A, id, {
      resolution: "confirmed_executed",
      note: "another note",
    });
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(first);
    const other = await resolve(t.A, id, { resolution: "confirmed_not_written", note: NOTE });
    expect(other.status).toBe(409);
    expect((await json(other)).code).toBe("not_unknown");
    expect(await statusOf(id)).toBe("SUCCEEDED");
    // Never reported: the execution is NOT_STARTED, not UNKNOWN.
    const key = await t.agentKey(t.A);
    const p = await json(
      await call(
        app(),
        "POST",
        "/v1/actions",
        key,
        {
          type: "custom.send_note",
          payload: { text: "fresh" },
          estimate: { amount_micros: "1", currency: "USD" },
          expires_at: new Date(T0.getTime() + HOUR).toISOString(),
        },
        "fresh",
      ),
    );
    const fresh = await resolve(t.A, String(p.action_id), {
      resolution: "confirmed_not_written",
      note: NOTE,
    });
    expect(fresh.status).toBe(409);
    expect((await json(fresh)).code).toBe("not_unknown");
  });

  it("confirmed_executed on a managed action is 400 (delegated only), also when it is UNKNOWN; confirmed_not_written settles it", async () => {
    const agentKey = await t.agentKey(t.A);
    const w = await json(
      await call(t.app, "POST", "/v1/workflows", agentKey, { site_id: t.A.sites[0] }, "w1"),
    );
    const prop = await json(
      await call(
        t.app,
        "POST",
        "/v1/actions",
        agentKey,
        {
          workflow_id: w.workflow_id,
          title: "Title",
          content: "Body",
          expires_at: new Date(T0.getTime() + HOUR).toISOString(),
        },
        "m1",
      ),
    );
    const id = String(prop.action_id);
    const [a0] = await t.db.select().from(actions).where(eq(actions.id, id));
    expect(
      (
        await call(t.app, "POST", `/v1/approvals/${id}/decision`, await t.humanKey(t.A), {
          decision: "approve",
          snapshot_hash: a0?.snapshotHash,
        })
      ).status,
    ).toBe(201);
    const sys = { kind: "system" } as const;
    await transition(t.db, t.A.org, id, "execution", "QUEUED", "DISPATCHING", sys, "dispatch", T0);
    await transition(t.db, t.A.org, id, "execution", "DISPATCHING", "UNKNOWN", sys, "dispatch", T0);
    const bad = await resolve(t.A, id, { resolution: "confirmed_executed", note: NOTE });
    expect(bad.status).toBe(400);
    expect((await json(bad)).detail).toBe("delegated only");
    expect(await statusOf(id)).toBe("UNKNOWN");
    const ok = await resolve(t.A, id, { resolution: "confirmed_not_written", note: NOTE });
    expect(ok.status).toBe(200);
    expect((await json(ok)).execution_status).toBe("FAILED");
  });

  it("the note and the body: blank, bidi, unknown field, bad resolution are 400; the stored note is normalised", async () => {
    await setup(t.A);
    const id = await unknownAction(t.A, "p1");
    for (const body of [
      { resolution: "confirmed_executed", note: "   " },
      { resolution: "confirmed_executed", note: "ok‮evil" },
      { resolution: "confirmed_executed", note: "x".repeat(1001) },
      { resolution: "confirmed_executed" },
      { resolution: "done", note: NOTE },
      { resolution: "confirmed_executed", note: NOTE, user_id: "x" },
    ])
      expect((await resolve(t.A, id, body)).status).toBe(400);
    expect(await statusOf(id)).toBe("UNKNOWN");
    const r = await resolve(t.A, id, { resolution: "confirmed_executed", note: "café\r\nok" });
    expect(r.status).toBe(200);
    const ev = (await t.db.select().from(actionEvents).where(eq(actionEvents.actionId, id))).find(
      (e) => e.source === "operator",
    );
    expect((ev?.data as { note?: string }).note).toBe("café\nok");
  });

  it("two tenants: an agent key is 403, B's human is the generic 404 and nothing moves; B settles its own", async () => {
    await setup(t.A);
    await setup(t.B);
    const mine = await unknownAction(t.A, "p1");
    const theirs = await unknownAction(t.B, "p1");
    const body = { resolution: "confirmed_executed", note: NOTE };
    const unknown = await resolve(t.A, "00000000-0000-4000-8000-000000000000", body);
    expect(unknown.status).toBe(404);
    const text = await unknown.text();
    const cross = await resolve(t.B, mine, body);
    expect(cross.status).toBe(404);
    expect(await cross.text()).toBe(text);
    const agent = await resolve(t.A, mine, body, await t.agentKey(t.A));
    expect(agent.status).toBe(403);
    expect(await statusOf(mine)).toBe("UNKNOWN");
    expect((await resolve(t.B, theirs, body)).status).toBe(200);
    expect(await statusOf(theirs)).toBe("SUCCEEDED");
    expect(await statusOf(mine)).toBe("UNKNOWN");
  });
});

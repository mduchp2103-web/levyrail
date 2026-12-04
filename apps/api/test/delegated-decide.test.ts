// LEV-012 A5a (docs/lev-012/spec.md §6.1, §10; docs/api-spec-v1.md §3.3, §3.4): what happens to a
// delegated action and its hold when a person decides, an agent cancels or the offer expires.
// Approving answers its decision (never 500) and queues nothing; every way out of the approval
// stage releases the hold exactly once, in the same transaction. Tenants A and B, one budget each.
import { actionEvents, actions, budgets, costEvents, costReservations, jobs } from "@levyrail/db";
import { and, eq } from "drizzle-orm";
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
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const budget = (o: Org, limit: string) =>
  t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: BigInt(limit) });
const propose = async (o: Org, idem: string, amount = "250000") =>
  json(
    await call(
      t.app,
      "POST",
      "/v1/actions",
      await t.agentKey(o),
      {
        type: "custom.send_note",
        payload: { text: idem },
        estimate: { amount_micros: amount, currency: "USD" },
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      idem,
    ),
  );
const holds = (o: Org) =>
  t.db.select().from(costReservations).where(eq(costReservations.orgId, o.org));
const decide = async (o: Org, p: Record<string, unknown>, decision: "approve" | "reject") =>
  call(t.app, "POST", `/v1/approvals/${String(p.action_id)}/decision`, await t.humanKey(o), {
    decision,
    snapshot_hash: p.snapshot_hash,
  });
const stateOf = async (id: string) => {
  const [a] = await t.db.select().from(actions).where(eq(actions.id, id));
  return `${a?.authorizationStatus ?? "?"}/${a?.executionStatus ?? "?"}`;
};
const releases = async (o: Org) =>
  (await t.db.select().from(costEvents).where(eq(costEvents.orgId, o.org))).filter(
    (e) => e.toStatus === "RELEASED",
  );

describe("a delegated action leaves the approval stage", () => {
  it("approve: 201 with its decision, AUTHORIZED, nothing queued, the hold stays", async () => {
    await budget(t.A, "1000000");
    const p = await propose(t.A, "k1");
    const r = await decide(t.A, p, "approve");
    expect(r.status).toBe(201);
    expect((await json(r)).decision).toBe("approve");
    expect(await stateOf(String(p.action_id))).toBe("AUTHORIZED/NOT_STARTED");
    // Only the expiry job of the proposal: approval queues no dispatch.
    expect(
      (await t.db.select().from(jobs).where(eq(jobs.orgId, t.A.org))).map((j) => j.kind),
    ).toEqual(["expire"]);
    expect((await holds(t.A))[0]?.status).toBe("RESERVED");
    // The same decision again is the stored one.
    expect((await decide(t.A, p, "approve")).status).toBe(200);
  });

  it("reject releases the hold once, and the budget fits another proposal", async () => {
    await budget(t.A, "300000");
    const p = await propose(t.A, "k1");
    expect((await propose(t.A, "k2")).code).toBe("budget_exceeded");
    const r = await decide(t.A, p, "reject");
    expect(r.status).toBe(201);
    expect(await stateOf(String(p.action_id))).toBe("REJECTED/NOT_STARTED");
    expect((await holds(t.A))[0]?.status).toBe("RELEASED");
    expect(await releases(t.A)).toHaveLength(1);
    expect((await propose(t.A, "k3")).action_id).toBeDefined();
  });

  it("cancel answers 200 and releases the hold once; a second cancel is the stored answer", async () => {
    await budget(t.A, "1000000");
    const p = await propose(t.A, "k1");
    const agent = await t.agentKey(t.A);
    const path = `/v1/actions/${String(p.action_id)}/cancel`;
    expect((await call(t.app, "POST", path, agent, {})).status).toBe(200);
    expect(await stateOf(String(p.action_id))).toBe("CANCELLED/NOT_STARTED");
    expect((await holds(t.A))[0]?.status).toBe("RELEASED");
    expect((await call(t.app, "POST", path, agent, {})).status).toBe(200);
    expect(await releases(t.A)).toHaveLength(1);
  });

  it("an offer that expired is EXPIRED at the decision (409 action_expired) and the hold is released", async () => {
    await budget(t.A, "1000000");
    const p = await propose(t.A, "k1");
    t.setNow(new Date(T0.getTime() + 2 * HOUR));
    const r = await decide(t.A, p, "approve");
    expect(r.status).toBe(409);
    expect((await json(r)).code).toBe("action_expired");
    expect(await stateOf(String(p.action_id))).toBe("EXPIRED/NOT_STARTED");
    expect((await holds(t.A))[0]?.status).toBe("RELEASED");
  });

  it("two tenants: B cannot decide or cancel A's action (404) and A's hold is untouched", async () => {
    await budget(t.A, "1000000");
    await budget(t.B, "1000000");
    const p = await propose(t.A, "k1");
    const b = await propose(t.B, "k1");
    expect((await decide(t.B, p, "reject")).status).toBe(404);
    const cancel = await call(
      t.app,
      "POST",
      `/v1/actions/${String(p.action_id)}/cancel`,
      await t.agentKey(t.B),
      {},
    );
    expect(cancel.status).toBe(404);
    expect(await stateOf(String(p.action_id))).toBe("PENDING/NOT_STARTED");
    expect((await holds(t.A))[0]?.status).toBe("RESERVED");
    // B's own action is B's to reject; A's hold is still there.
    expect((await decide(t.B, b, "reject")).status).toBe(201);
    expect((await holds(t.B))[0]?.status).toBe("RELEASED");
    expect((await holds(t.A))[0]?.status).toBe("RESERVED");
  });

  it("the events of a rejected delegated action are the proposal's and the decision's, in order", async () => {
    await budget(t.A, "1000000");
    const p = await propose(t.A, "k1");
    await decide(t.A, p, "reject");
    const ev = await t.db
      .select()
      .from(actionEvents)
      .where(and(eq(actionEvents.orgId, t.A.org), eq(actionEvents.actionId, String(p.action_id))));
    expect(ev.map((e) => `${e.axis}:${e.toStatus}`)).toEqual(["authorization:REJECTED"]);
  });
});

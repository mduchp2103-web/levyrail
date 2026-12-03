// LEV-012 A5a (docs/api-spec-v1.md §4.1; ADR-006 §2.8, ADR-007 §2.6, ADR-008): `POST /v1/actions`
// with a delegated body. The action, its snapshot, the policy decision and the budget hold are one
// transaction; a DENY takes no hold; a replay answers the original; every refusal writes nothing.
// PGlite, all migrations. Tenants A and B, two sites each, one budget each (USD).
import { actionSnapshot } from "@levyrail/actions-core";
import {
  actionEvents,
  actionSnapshots,
  actions,
  budgets,
  costReservations,
  insertPolicyVersion,
  modelOperations,
  setKillSwitch,
  withOrg,
} from "@levyrail/db";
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
const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const budget = (o: Org, limit: string, currency = "USD") =>
  t.db.insert(budgets).values({ orgId: o.org, currency, limitMicros: BigInt(limit) });
const policy = (o: Org, rules: unknown[], hash: string) =>
  withOrg(t.db, o.org, (tx) =>
    insertPolicyVersion(tx, {
      orgId: o.org,
      document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules },
      documentHash: hash,
      createdByUserId: o.user,
    }),
  );
const ALLOW = { id: "allow-custom", effect: "ALLOW", when: { action_type: ["custom.*"] } };
const DENY = { id: "deny-custom", effect: "DENY", when: { action_type: ["custom.*"] } };

const body = (over: Record<string, unknown> = {}) => ({
  type: "custom.send_note",
  payload: { to: "ops", text: "hello" },
  estimate: { amount_micros: "250000", currency: "USD" },
  expires_at: new Date(T0.getTime() + HOUR).toISOString(),
  ...over,
});
const propose = async (o: Org, idem: string, over: Record<string, unknown> = {}) =>
  call(t.app, "POST", "/v1/actions", await t.agentKey(o), body(over), idem);
const holds = (o: Org) =>
  t.db.select().from(costReservations).where(eq(costReservations.orgId, o.org));
const rows = (o: Org) => t.db.select().from(actions).where(eq(actions.orgId, o.org));

describe("a delegated proposal", () => {
  it("REQUIRE_APPROVAL with no policy: 201, a generic delegated action, its snapshot and one hold", async () => {
    await budget(t.A, "1000000");
    const r = await propose(t.A, "k1");
    expect(r.status).toBe(201);
    const res = await json(r);
    const { snapshot, hash } = actionSnapshot({
      action_type: "custom.send_note",
      execution_mode: "delegated",
      org_id: t.A.org,
      agent_id: t.A.agent,
      payload_schema: "levyrail.custom.v1",
      payload: { to: "ops", text: "hello" },
      target: null,
      estimate: {
        state: "known",
        amount_micros: "250000",
        currency: "USD",
        basis: "customer_estimate",
      },
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
    });
    expect(res).toEqual({
      action_id: expect.any(String) as string,
      type: "custom.send_note",
      execution_mode: "delegated",
      snapshot_schema: "levyrail.action.v1",
      snapshot_hash: hash,
      expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      policy: { version: null, decision: "REQUIRE_APPROVAL" },
    });
    const [a] = await rows(t.A);
    expect(a).toMatchObject({
      id: res.action_id,
      targetKind: "generic",
      executionMode: "delegated",
      type: "custom.send_note",
      agentId: t.A.agent,
      siteId: null,
      postId: null,
      authorizationStatus: "PENDING",
      executionStatus: "NOT_STARTED",
    });
    const [s] = await t.db.select().from(actionSnapshots).where(eq(actionSnapshots.orgId, t.A.org));
    expect(s?.content).toEqual(snapshot);
    const [h] = await holds(t.A);
    expect(h).toMatchObject({ status: "RESERVED", amountMicros: 250_000n });
    const [op] = await t.db
      .select()
      .from(modelOperations)
      .where(eq(modelOperations.orgId, t.A.org));
    expect(op).toMatchObject({
      kind: "action",
      actionId: res.action_id,
      currency: "USD",
      costCapMicros: 250_000n,
    });
  });

  it("ALLOW is AUTHORIZED at once, with its events; DENY is a closed 201 that takes no hold, even with no budget", async () => {
    await budget(t.A, "1000000");
    await policy(t.A, [ALLOW], "a".repeat(64));
    const ok = await propose(t.A, "k-allow");
    expect(ok.status).toBe(201);
    expect((await json(ok)).policy).toEqual({ version: 1, decision: "ALLOW" });
    const [allowed] = await rows(t.A);
    expect(allowed).toMatchObject({ authorizationStatus: "AUTHORIZED", executionStatus: "NOT_STARTED" });
    expect(await holds(t.A)).toHaveLength(1);

    // B has no budget at all and a DENY: still a 201, and nothing is held.
    await policy(t.B, [DENY], "b".repeat(64));
    const denied = await propose(t.B, "k-deny");
    expect(denied.status).toBe(201);
    expect((await json(denied)).policy).toEqual({ version: 1, decision: "DENY" });
    const [d] = await rows(t.B);
    expect(d).toMatchObject({ authorizationStatus: "DENIED" });
    expect(await holds(t.B)).toHaveLength(0);
    const ev = await t.db.select().from(actionEvents).where(eq(actionEvents.orgId, t.B.org));
    expect(ev.map((e) => e.toState)).toContain("DENIED");
  });

  it("a replay answers 200 with the same body, whatever expires_at it sends; another body is 409; one hold in all", async () => {
    await budget(t.A, "1000000");
    const first = await propose(t.A, "k1");
    const original = await json(first);
    const again = await propose(t.A, "k1", {
      expires_at: new Date(T0.getTime() + 2 * HOUR).toISOString(),
    });
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(original);
    const other = await propose(t.A, "k1", { payload: { to: "ops", text: "changed" } });
    expect(other.status).toBe(409);
    expect((await json(other)).code).toBe("idempotency_key_mismatch");
    // execution_mode absent counts as delegated: sending it spelled out is the same proposal.
    const spelled = await propose(t.A, "k1", { execution_mode: "delegated" });
    expect(spelled.status).toBe(200);
    expect(await rows(t.A)).toHaveLength(1);
    expect(await holds(t.A)).toHaveLength(1);
  });

  it("two tenants: the same key makes two actions; each holds only its own budget; the org is the key's", async () => {
    await budget(t.A, "300000");
    await budget(t.B, "300000");
    const a = await propose(t.A, "same-key");
    const b = await propose(t.B, "same-key");
    expect([a.status, b.status]).toEqual([201, 201]);
    expect((await json(a)).action_id).not.toBe((await json(b)).action_id);
    expect((await holds(t.A))[0]?.amountMicros).toBe(250_000n);
    expect((await holds(t.B))[0]?.amountMicros).toBe(250_000n);
    // A's budget has 50 000 left: a second hold of 250 000 does not fit, B's headroom is no help.
    const over = await propose(t.A, "k2");
    expect(over.status).toBe(409);
    expect((await json(over)).code).toBe("budget_exceeded");
    expect(await rows(t.A)).toHaveLength(1);
  });

  it("budget refusals write nothing: exceeded 409, no budget in that currency 422", async () => {
    await budget(t.A, "100000");
    const big = await propose(t.A, "k1");
    expect(big.status).toBe(409);
    expect((await json(big)).code).toBe("budget_exceeded");
    const eur = await propose(t.A, "k2", { estimate: { amount_micros: "1", currency: "EUR" } });
    expect(eur.status).toBe(422);
    expect((await json(eur)).code).toBe("budget_unavailable");
    expect(await rows(t.A)).toHaveLength(0);
    expect(await holds(t.A)).toHaveLength(0);
    expect(
      await t.db.select().from(modelOperations).where(eq(modelOperations.orgId, t.A.org)),
    ).toHaveLength(0);
    // The refusal is not remembered under the key: after the limit is raised the same key works.
    await t.db.update(budgets).set({ limitMicros: 1_000_000n }).where(eq(budgets.orgId, t.A.org));
    expect((await propose(t.A, "k1")).status).toBe(201);
  });

  it("an estimate of 0 is explicit and holds 0", async () => {
    await budget(t.A, "0");
    const r = await propose(t.A, "k0", { estimate: { amount_micros: "0", currency: "USD" } });
    expect(r.status).toBe(201);
    expect((await holds(t.A))[0]?.amountMicros).toBe(0n);
  });

  it("refuses before any write: managed mode, unknown type, bad payload, bad expiry, a human key", async () => {
    await budget(t.A, "1000000");
    const cases: [Record<string, unknown>, number, string][] = [
      [{ execution_mode: "managed" }, 403, "execution_mode_not_allowed"],
      [{ type: "payments.refund" }, 422, "unknown_action_type"],
      [{ type: "http.request", payload: { method: "GET" } }, 422, "invalid_payload"],
      [{ payload: { n: 1.5 } }, 422, "invalid_payload"],
      [{ expires_at: new Date(T0.getTime() - 1).toISOString() }, 422, "invalid_expiry"],
      [{ expires_at: new Date(T0.getTime() + 8 * 24 * HOUR).toISOString() }, 422, "invalid_expiry"],
      [{ agent_id: t.B.agent }, 400, "validation_failed"],
      [{ org_id: t.B.org }, 400, "validation_failed"],
    ];
    for (const [over, status, code] of cases) {
      const r = await propose(t.A, "k-bad", over);
      expect([r.status, (await json(r)).code]).toEqual([status, code]);
    }
    const human = await call(t.app, "POST", "/v1/actions", await t.humanKey(t.A), body(), "k-h");
    expect(human.status).toBe(403);
    expect(await rows(t.A)).toHaveLength(0);
  });

  it("a kill switch refuses it (403 kill_switch_active, scope only) and nothing is written", async () => {
    await budget(t.A, "1000000");
    await setKillSwitch(t.db, t.A.org, {
      userId: t.A.user,
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: "maintenance window for the migration of acme",
    });
    const r = await propose(t.A, "k1");
    expect(r.status).toBe(403);
    const p = await json(r);
    expect(p.code).toBe("kill_switch_active");
    expect(JSON.stringify(p)).not.toContain("maintenance");
    expect(await rows(t.A)).toHaveLength(0);
    expect(await holds(t.A)).toHaveLength(0);
    // B is not covered by A's switch.
    await budget(t.B, "1000000");
    expect((await propose(t.B, "k1")).status).toBe(201);
  });
});

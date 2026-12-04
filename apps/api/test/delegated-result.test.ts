// LEV-012 A5c (docs/api-spec-v1.md §4.3; ADR-007 §2.5): `POST /v1/actions/{id}/result`. One report
// per action, by the execution token; a replay of the key is the stored answer; every "not yours"
// (wrong, foreign, malformed token, another tenant or agent) is the one generic 404; a kill switch
// never refuses it; reported cost is metered once per provider request id. PGlite, all migrations.
// Tenants A and B, two agents in A, one budget each.
import {
  actions,
  budgets,
  costReservations,
  costEvents,
  executionTokens,
  setKillSwitch,
  usageRecords,
} from "@levyrail/db";
import { loadTokenKeys } from "@levyrail/actions-core";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/index.js";
import { HOUR, PEPPER, T0, call, setupActions } from "./actions-harness.js";
import { withOrg, insertPolicyVersion } from "@levyrail/db";

let t: Awaited<ReturnType<typeof setupActions>>;
beforeEach(async () => {
  t = await setupActions();
});
afterEach(async () => {
  await t.client.close();
});

type Org = typeof t.A;
const b64 = (n: number) => Buffer.alloc(32, n).toString("base64url");
const KEYS = loadTokenKeys({
  LEVYRAIL_TOKEN_KEYS: `k1=${b64(1)}`,
  LEVYRAIL_TOKEN_ACTIVE_KID: "k1",
});
const appWith = (tokenKeys?: typeof KEYS) =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    now: () => T0,
    ...(tokenKeys === undefined ? {} : { tokenKeys }),
  });

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const budget = (o: Org, limit = 1_000_000n) =>
  t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: limit });
const allow = (o: Org) =>
  withOrg(t.db, o.org, (tx) =>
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

/** An action of `o` with its execution token: proposed (ALLOW), then the token requested. */
async function withToken(
  o: Org,
  idem: string,
  opts: { agent?: string; ttl?: number; app?: ReturnType<typeof appWith> } = {},
) {
  const app = opts.app ?? appWith(KEYS);
  const key = await t.agentKey(o, opts.agent ?? o.agent);
  const p = await json(
    await call(
      app,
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
    await call(
      app,
      "POST",
      `/v1/actions/${id}/execution-token`,
      key,
      opts.ttl === undefined ? {} : { ttl_seconds: opts.ttl },
      `tok-${idem}`,
    ),
  );
  return { id, token: String(tk.execution_token), key, app };
}

const item = (n: number, amount = "100000") => ({
  provider_id: "acme-mail",
  provider_request_id: `req-${n}`,
  amount_micros: amount,
});
const report = (
  a: { id: string; key: string; app: ReturnType<typeof appWith> },
  body: Record<string, unknown>,
  idem = "r1",
) => call(a.app, "POST", `/v1/actions/${a.id}/result`, a.key, body, idem);
const ok = (token: string, extra: Record<string, unknown> = {}) => ({
  execution_token: token,
  outcome: "succeeded",
  cost: { state: "reported", items: [item(1)] },
  ...extra,
});
const stateOf = async (id: string) =>
  (await t.db.select().from(actions).where(eq(actions.id, id)))[0]?.executionStatus;

describe("the result report", () => {
  it("201 succeeded with cost: SUCCEEDED, the item is recorded and metered once, the token is redeemed", async () => {
    await budget(t.A);
    await allow(t.A);
    const a = await withToken(t.A, "p1");
    const r = await report(a, ok(a.token, { external_action_id: "ext-1" }));
    expect(r.status).toBe(201);
    expect(await json(r)).toEqual({
      action_id: a.id,
      execution_status: "SUCCEEDED",
      evidence_level: "self_reported",
      late: false,
      cost: { state: "reported", items: [{ ...item(1), status: "recorded" }] },
    });
    expect(await stateOf(a.id)).toBe("SUCCEEDED");
    expect(await t.db.select().from(usageRecords)).toHaveLength(1);
    const [tok] = await t.db
      .select()
      .from(executionTokens)
      .where(eq(executionTokens.actionId, a.id));
    expect(tok?.redeemedAt).not.toBeNull();
  });

  it("a replay of the key is the stored answer (200); another body is 409 idempotency_key_mismatch; another key is 409 result_already_reported", async () => {
    await budget(t.A);
    await allow(t.A);
    const a = await withToken(t.A, "p1");
    const first = await json(await report(a, ok(a.token)));
    const again = await report(a, ok(a.token));
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(first);
    const other = await report(a, ok(a.token, { outcome: "failed" }));
    expect(other.status).toBe(409);
    expect((await json(other)).code).toBe("idempotency_key_mismatch");
    const second = await report(a, ok(a.token), "r2");
    expect(second.status).toBe(409);
    expect((await json(second)).code).toBe("result_already_reported");
    expect(await t.db.select().from(usageRecords)).toHaveLength(1);
  });

  it("failed with an empty item list ends FAILED and settles the hold at zero; unknown with cost unknown stays UNKNOWN and the hold pending", async () => {
    await budget(t.A);
    await allow(t.A);
    const f = await withToken(t.A, "p1");
    const rf = await report(f, {
      execution_token: f.token,
      outcome: "failed",
      cost: { state: "reported", items: [] },
    });
    expect(rf.status).toBe(201);
    expect(((await json(rf)).cost as { state: string }).state).toBe("reported");
    expect(await stateOf(f.id)).toBe("FAILED");
    const u = await withToken(t.A, "p2");
    const ru = await report(u, {
      execution_token: u.token,
      outcome: "unknown",
      cost: { state: "unknown" },
    });
    expect(ru.status).toBe(201);
    const body = await json(ru);
    expect(body.execution_status).toBe("UNKNOWN");
    expect(body.cost).toEqual({ state: "unknown" });
    expect(await stateOf(u.id)).toBe("UNKNOWN");
    const holds = await t.db.select().from(costReservations);
    // `items: []` states it cost nothing (settled at zero); `unknown` leaves the hold pending.
    expect(holds.map((h) => h.status).sort()).toEqual(["METERED", "PENDING"]);
  });

  it("an item whose provider request id repeats, in the report or in another, is duplicate and not counted again", async () => {
    await budget(t.A);
    await allow(t.A);
    const a = await withToken(t.A, "p1");
    const b = await withToken(t.A, "p2");
    const ra = await json(
      await report(
        a,
        ok(a.token, { cost: { state: "reported", items: [item(1), item(1), item(2)] } }),
      ),
    );
    expect((ra.cost as { items: { status: string }[] }).items.map((i) => i.status)).toEqual([
      "recorded",
      "duplicate",
      "recorded",
    ]);
    const rb = await json(
      await report(b, ok(b.token, { cost: { state: "reported", items: [item(2)] } })),
    );
    expect((rb.cost as { items: { status: string }[] }).items[0]?.status).toBe("duplicate");
    expect(await t.db.select().from(usageRecords)).toHaveLength(2);
  });

  it("a cost above the reservation is recorded in full and blocks the budget: the next proposal is 409 budget_blocked", async () => {
    await budget(t.A);
    await allow(t.A);
    const a = await withToken(t.A, "p1");
    const r = await report(
      a,
      ok(a.token, { cost: { state: "reported", items: [item(1, "400000")] } }),
    );
    expect(r.status).toBe(201);
    const [rec] = await t.db.select().from(usageRecords);
    expect(rec?.amountMicros).toBe(400000n);
    const next = await call(
      a.app,
      "POST",
      "/v1/actions",
      a.key,
      {
        type: "custom.send_note",
        payload: { text: "next" },
        estimate: { amount_micros: "1", currency: "USD" },
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      "p-next",
    );
    expect(next.status).toBe(409);
    expect((await json(next)).code).toBe("budget_blocked");
    expect((await t.db.select().from(costEvents)).length).toBeGreaterThan(0);
  });

  it("a late report (the token expired) is stored and its cost recorded; late is true", async () => {
    await budget(t.A);
    await allow(t.A);
    const a = await withToken(t.A, "p1", { ttl: 1 });
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const r = await report(a, ok(a.token));
    expect(r.status).toBe(201);
    const body = await json(r);
    expect(body.late).toBe(true);
    expect(await t.db.select().from(usageRecords)).toHaveLength(1);
  });

  it("a kill switch never refuses a report", async () => {
    await budget(t.A);
    await allow(t.A);
    const a = await withToken(t.A, "p1");
    await setKillSwitch(t.db, t.A.org, {
      userId: t.A.user,
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: "maintenance window for the migration of acme",
    });
    expect((await report(a, ok(a.token))).status).toBe(201);
  });

  it("two tenants: a wrong, foreign, malformed or oversized token, another tenant's or agent's key, an unknown id are one generic 404", async () => {
    await budget(t.A);
    await budget(t.B);
    await allow(t.A);
    await allow(t.B);
    const mine = await withToken(t.A, "p1");
    const mine2 = await withToken(t.A, "p2");
    const theirs = await withToken(t.B, "p1");
    const unknown = "00000000-0000-4000-8000-000000000000";
    const baseline = await report({ ...mine, id: unknown }, ok(mine.token));
    expect(baseline.status).toBe(404);
    const text = await baseline.text();
    const bKey = await t.agentKey(t.B);
    const a2Key = await t.agentKey(t.A, t.A.agent2);
    const flipped = `${mine.token.slice(0, -1)}${mine.token.endsWith("A") ? "B" : "A"}`;
    const cases: [string, Response | Promise<Response>][] = [
      ["another action's token", report(mine, ok(mine2.token))],
      ["another tenant's token", report(mine, ok(theirs.token))],
      ["a changed MAC", report(mine, ok(flipped))],
      ["not a token", report(mine, ok("nope"))],
      ["oversized", report(mine, ok("x".repeat(100_000)))],
      ["another tenant's key", report({ ...mine, key: bKey }, ok(mine.token))],
      ["another agent's key", report({ ...mine, key: a2Key }, ok(mine.token))],
      ["my key on their action", report({ ...theirs, key: mine.key }, ok(theirs.token))],
    ];
    for (const [name, res] of cases) {
      const r = await res;
      expect(r.status, name).toBe(404);
      expect(await r.text(), name).toBe(text);
    }
    expect(await t.db.select().from(usageRecords)).toHaveLength(0);
    expect(await stateOf(mine.id)).toBe("DISPATCHING");
    // Each side can still report its own.
    expect((await report(theirs, ok(theirs.token))).status).toBe(201);
    expect((await report(mine, ok(mine.token))).status).toBe(201);
  });

  it("the body: unknown fields and a bad cost are 400, a missing Idempotency-Key is 400, a human key is 403", async () => {
    await budget(t.A);
    await allow(t.A);
    const a = await withToken(t.A, "p1");
    expect((await report(a, ok(a.token, { agent_id: "x" }))).status).toBe(400);
    expect((await report(a, ok(a.token, { outcome: "done" }))).status).toBe(400);
    expect(
      (await report(a, ok(a.token, { cost: { state: "reported", items: [item(1, "-5")] } })))
        .status,
    ).toBe(400);
    const noKey = await call(a.app, "POST", `/v1/actions/${a.id}/result`, a.key, ok(a.token));
    expect(noKey.status).toBe(400);
    const human = await report({ ...a, key: await t.humanKey(t.A) }, ok(a.token));
    expect(human.status).toBe(403);
    expect(await stateOf(a.id)).toBe("DISPATCHING");
  });

  it("without signing keys no token can exist: the generic 404, nothing written", async () => {
    await budget(t.A);
    await allow(t.A);
    const a = await withToken(t.A, "p1");
    const r = await report({ ...a, app: appWith() }, ok(a.token));
    expect(r.status).toBe(404);
    expect(await stateOf(a.id)).toBe("DISPATCHING");
  });
});

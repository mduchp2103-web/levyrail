// LEV-012 A5b (docs/api-spec-v1.md §4.2; ADR-007 §2.3): `POST /v1/actions/{id}/execution-token`.
// One token per action, ever; a replay of the same Idempotency-Key is the same token (also after
// the signing key rotated); the database keeps only sha256(token); every "not yours" is the one
// generic 404. PGlite, all migrations. Tenants A and B, two agents in A, one budget each.
import {
  actionEvents,
  actions,
  budgets,
  costReservations,
  executionTokens,
  jobs,
  insertPolicyVersion,
  setKillSwitch,
  withOrg,
} from "@levyrail/db";
import { loadTokenKeys, parseExecutionToken, verifyExecutionToken } from "@levyrail/actions-core";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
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
const b64 = (n: number) => Buffer.alloc(32, n).toString("base64url");
const keysOf = (active: string, kids: Record<string, number>) =>
  loadTokenKeys({
    LEVYRAIL_TOKEN_KEYS: Object.entries(kids)
      .map(([kid, n]) => `${kid}=${b64(n)}`)
      .join(","),
    LEVYRAIL_TOKEN_ACTIVE_KID: active,
  });
const appWith = (tokenKeys?: ReturnType<typeof keysOf>, tokenTtlSeconds?: number) =>
  createApp({
    db: t.db,
    apiKey: { pepper: PEPPER },
    logger: { error: () => undefined },
    now: () => T0,
    ...(tokenKeys === undefined ? {} : { tokenKeys }),
    ...(tokenTtlSeconds === undefined ? {} : { tokenTtlSeconds }),
  });
const K1 = keysOf("k1", { k1: 1 });

const json = async (r: Response) => (await r.json()) as Record<string, unknown>;
const budget = (o: Org) =>
  t.db.insert(budgets).values({ orgId: o.org, currency: "USD", limitMicros: 1_000_000n });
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
/** An AUTHORIZED action of `o` (an ALLOW policy), proposed by its first agent, or agent2. */
async function authorized(o: Org, idem: string, agent = o.agent) {
  const p = await json(
    await call(
      t.app,
      "POST",
      "/v1/actions",
      await t.agentKey(o, agent),
      {
        type: "custom.send_note",
        payload: { text: idem },
        estimate: { amount_micros: "250000", currency: "USD" },
        expires_at: new Date(T0.getTime() + HOUR).toISOString(),
      },
      idem,
    ),
  );
  return String(p.action_id);
}
const token = (app: ReturnType<typeof appWith>, key: string, id: string, idem: string, body = {}) =>
  call(app, "POST", `/v1/actions/${id}/execution-token`, key, body, idem);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("the execution token", () => {
  it("201: a token bound to the action; the database keeps its hash, the hold starts, the job is queued", async () => {
    await budget(t.A);
    await allow(t.A);
    const id = await authorized(t.A, "p1");
    const app = appWith(K1);
    const r = await token(app, await t.agentKey(t.A), id, "t1");
    expect(r.status).toBe(201);
    const res = await json(r);
    const [a] = await t.db.select().from(actions).where(eq(actions.id, id));
    expect(res).toEqual({
      action_id: id,
      execution_token: expect.stringMatching(/^lrx1\./) as string,
      expires_at: expect.any(String) as string,
      snapshot_hash: a?.snapshotHash,
    });
    const tok = String(res.execution_token);
    const parsed = parseExecutionToken(tok);
    expect(parsed?.kid).toBe("k1");
    expect(parsed?.expiresAtSeconds).toBe(Math.floor(Date.parse(String(res.expires_at)) / 1000));
    // The window is the database clock's: about 600 s from now.
    expect(Date.parse(String(res.expires_at)) - Date.now()).toBeGreaterThan(590_000);
    expect(Date.parse(String(res.expires_at)) - Date.now()).toBeLessThanOrEqual(600_000);
    const [row] = await t.db.select().from(executionTokens).where(eq(executionTokens.actionId, id));
    expect(row?.tokenHash).toBe(sha(tok));
    expect(JSON.stringify(row)).not.toContain(tok);
    expect(
      verifyExecutionToken(K1, tok, {
        tokenId: parsed?.tokenId ?? "",
        actionId: id,
        orgId: t.A.org,
        snapshotHash: a?.snapshotHash ?? "",
        reservationId: row?.reservationId ?? "",
        expiresAtSeconds: parsed?.expiresAtSeconds ?? 0,
      }).ok,
    ).toBe(true);
    expect(a?.executionStatus).toBe("DISPATCHING");
    expect((await t.db.select().from(costReservations))[0]?.status).toBe("PENDING");
    expect(
      (await t.db.select().from(jobs).where(eq(jobs.actionId, id))).map((j) => j.kind).sort(),
    ).toEqual(["expire", "token_expiry"]);
    const ev = await t.db.select().from(actionEvents).where(eq(actionEvents.actionId, id));
    expect(ev.some((e) => e.axis === "execution" && e.toStatus === "DISPATCHING")).toBe(true);
  });

  it("ttl_seconds lowers the lifetime to whole seconds; more than 600 or less than 1 is 400", async () => {
    await budget(t.A);
    await allow(t.A);
    const id = await authorized(t.A, "p1");
    const key = await t.agentKey(t.A);
    const app = appWith(K1);
    expect((await token(app, key, id, "t0", { ttl_seconds: 601 })).status).toBe(400);
    expect((await token(app, key, id, "t0", { ttl_seconds: 0 })).status).toBe(400);
    expect((await token(app, key, id, "t0", { agent_id: "x" })).status).toBe(400);
    const r = await token(app, key, id, "t1", { ttl_seconds: 30 });
    expect(r.status).toBe(201);
    const left = Date.parse(String((await json(r)).expires_at)) - Date.now();
    expect(left).toBeGreaterThan(25_000);
    expect(left).toBeLessThanOrEqual(30_000);
  });

  it("a one-second ask is never refused for being too short: it lives between 1 and 2 seconds (spec §4.2)", async () => {
    await budget(t.A);
    await allow(t.A);
    const key = await t.agentKey(t.A);
    const app = appWith(K1);
    // The database refuses a token whose second has already passed when it looks; the expiry is
    // therefore at least one whole second ahead of the instant the request was sent.
    for (const [n, ttl] of [
      [0, 1],
      [1, 2],
    ] as const) {
      const id = await authorized(t.A, `short${String(n)}`);
      const before = Date.now();
      const r = await token(app, key, id, `s${String(n)}`, { ttl_seconds: ttl });
      expect(r.status).toBe(201);
      const left = Date.parse(String((await json(r)).expires_at)) - before;
      expect(left).toBeGreaterThan(1_000);
      expect(left).toBeLessThanOrEqual(2_100);
    }
  });

  it("the deployment's cap (tokenTtlSeconds) only lowers: no ask and a larger ask get the cap, a smaller one its own", async () => {
    await budget(t.A);
    await allow(t.A);
    const key = await t.agentKey(t.A);
    const app = appWith(K1, 60);
    const lives = async (n: number, body: Record<string, number>) => {
      const id = await authorized(t.A, `cap${String(n)}`);
      const before = Date.now();
      const r = await token(app, key, id, `c${String(n)}`, body);
      expect(r.status).toBe(201);
      return Date.parse(String((await json(r)).expires_at)) - before;
    };
    const none = await lives(0, {});
    const big = await lives(1, { ttl_seconds: 600 });
    const small = await lives(2, { ttl_seconds: 10 });
    for (const ms of [none, big]) {
      expect(ms).toBeGreaterThan(58_000);
      expect(ms).toBeLessThanOrEqual(60_100);
    }
    expect(small).toBeGreaterThan(8_000);
    expect(small).toBeLessThanOrEqual(10_100);
  });

  it("a replay is the same token whatever the body; another key is 409 token_already_issued", async () => {
    await budget(t.A);
    await allow(t.A);
    const id = await authorized(t.A, "p1");
    const key = await t.agentKey(t.A);
    const app = appWith(K1);
    const first = await json(await token(app, key, id, "t1", { ttl_seconds: 60 }));
    const again = await token(app, key, id, "t1", { ttl_seconds: 600 });
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(first);
    const other = await token(app, key, id, "t2");
    expect(other.status).toBe(409);
    expect((await json(other)).code).toBe("token_already_issued");
    expect(await t.db.select().from(executionTokens)).toHaveLength(1);
  });

  it("a replay after the active key rotated returns the same token (signed with the row's kid)", async () => {
    await budget(t.A);
    await allow(t.A);
    const id = await authorized(t.A, "p1");
    const key = await t.agentKey(t.A);
    const first = await json(await token(appWith(K1), key, id, "t1"));
    const rotated = keysOf("k2", { k1: 1, k2: 2 });
    const again = await token(appWith(rotated), key, id, "t1");
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(first);
    // A row whose kid is no longer configured cannot be replayed: a clear 503, never a new token.
    const gone = await token(appWith(keysOf("k2", { k2: 2 })), key, id, "t1");
    expect(gone.status).toBe(503);
    expect(await t.db.select().from(executionTokens)).toHaveLength(1);
  });

  it("an action that is not AUTHORIZED, or whose token was issued, is 409 action_not_executable", async () => {
    await budget(t.A);
    const pending = await authorized(t.A, "p1"); // no policy: REQUIRE_APPROVAL → PENDING
    const key = await t.agentKey(t.A);
    const app = appWith(K1);
    const r = await token(app, key, pending, "t1");
    expect(r.status).toBe(409);
    const p = await json(r);
    expect(p.code).toBe("action_not_executable");
    expect(String(p.detail)).toContain("PENDING");
    expect(await t.db.select().from(executionTokens)).toHaveLength(0);
    // After the human approves it, the token is issued.
    const [a] = await t.db.select().from(actions).where(eq(actions.id, pending));
    const ok = await call(app, "POST", `/v1/approvals/${pending}/decision`, await t.humanKey(t.A), {
      decision: "approve",
      snapshot_hash: a?.snapshotHash,
    });
    expect(ok.status).toBe(201);
    expect((await token(app, key, pending, "t1")).status).toBe(201);
  });

  it("a managed action, and a delegated action closed before it held anything (DENIED), are 409 action_not_executable naming the state, not the generic 404 (#772)", async () => {
    await budget(t.A);
    await budget(t.B);
    await allow(t.A);
    await allow(t.B);
    const app = appWith(K1);
    // a managed WordPress action of A (workflow, then publish), proposed with the agent's key
    const agent = await t.agentKey(t.A);
    const w = (await (
      await call(t.app, "POST", "/v1/workflows", agent, { site_id: t.A.sites[0] }, "w-m1")
    ).json()) as { workflow_id: string };
    const proposed = (await (
      await call(
        t.app,
        "POST",
        "/v1/actions",
        agent,
        {
          workflow_id: w.workflow_id,
          title: "Title",
          content: "Body",
          expires_at: new Date(T0.getTime() + HOUR).toISOString(),
        },
        "m1",
      )
    ).json()) as { action_id: string };
    const managed = proposed.action_id;
    const m = await token(app, await t.agentKey(t.A), managed, "t1");
    expect(m.status).toBe(409);
    expect(await json(m)).toMatchObject({ code: "action_not_executable", detail: "managed" });
    // DENIED: a policy version 2 that denies the type
    await withOrg(t.db, t.A.org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: t.A.org,
        document: {
          schema: "levyrail.policy.v1",
          default: "REQUIRE_APPROVAL",
          rules: [{ id: "deny-custom", effect: "DENY", when: { action_type: ["custom.*"] } }],
        },
        documentHash: "b".repeat(64),
        createdByUserId: t.A.user,
      }),
    );
    const denied = await authorized(t.A, "d1");
    const d = await token(app, await t.agentKey(t.A), denied, "t2");
    expect(d.status).toBe(409);
    expect(await json(d)).toMatchObject({ code: "action_not_executable", detail: "DENIED" });
    // Another agent of A and tenant B still get the generic 404 for both ids, as for an unknown id.
    const unknown = "00000000-0000-4000-8000-000000000000";
    const baseline = await token(app, await t.agentKey(t.A), unknown, "t3");
    expect(baseline.status).toBe(404);
    const body = await baseline.text();
    for (const id of [managed, denied])
      for (const key of [await t.agentKey(t.A, t.A.agent2), await t.agentKey(t.B)]) {
        const r = await token(app, key, id, "t-x");
        expect(r.status).toBe(404);
        expect(await r.text()).toBe(body);
      }
    expect(await t.db.select().from(executionTokens)).toHaveLength(0);
  });

  it("a kill switch refuses a new token (403, scope only); a replay is the stored token", async () => {
    await budget(t.A);
    await allow(t.A);
    const issued = await authorized(t.A, "p1");
    const fresh = await authorized(t.A, "p2");
    const key = await t.agentKey(t.A);
    const app = appWith(K1);
    const first = await json(await token(app, key, issued, "t1"));
    await setKillSwitch(t.db, t.A.org, {
      userId: t.A.user,
      scope: "org",
      apiKeyId: null,
      state: "on",
      reason: "maintenance window for the migration of acme",
    });
    const refused = await token(app, key, fresh, "t1");
    expect(refused.status).toBe(403);
    const p = await json(refused);
    expect(p.code).toBe("kill_switch_active");
    expect(JSON.stringify(p)).not.toContain("maintenance");
    expect(
      (await t.db.select().from(actions).where(eq(actions.id, fresh)))[0]?.executionStatus,
    ).toBe("NOT_STARTED");
    const replay = await token(app, key, issued, "t1");
    expect(replay.status).toBe(200);
    expect((await json(replay)).execution_token).toBe(first.execution_token);
  });

  it("two tenants: another tenant's key, another agent's key, a human key and an unknown id all get the one generic 404 or 403", async () => {
    await budget(t.A);
    await budget(t.B);
    await allow(t.A);
    await allow(t.B);
    const mine = await authorized(t.A, "p1");
    const theirs = await authorized(t.B, "p1");
    const app = appWith(K1);
    const unknown = "00000000-0000-4000-8000-000000000000";
    const baseline = await token(app, await t.agentKey(t.A), unknown, "t1");
    expect(baseline.status).toBe(404);
    const body = await baseline.text();
    for (const [key, id] of [
      [await t.agentKey(t.B), mine], // another tenant
      [await t.agentKey(t.A, t.A.agent2), mine], // another agent of the same org
      [await t.agentKey(t.A), theirs], // my key on their action
    ] as const) {
      const r = await token(app, key, id, "t-x");
      expect(r.status).toBe(404);
      expect(await r.text()).toBe(body);
    }
    const human = await token(app, await t.humanKey(t.A), mine, "t-h");
    expect(human.status).toBe(403);
    // Nothing moved on either side.
    expect(await t.db.select().from(executionTokens)).toHaveLength(0);
    // B can issue its own; A's action is still untouched.
    expect((await token(app, await t.agentKey(t.B), theirs, "t1")).status).toBe(201);
    expect(
      (await t.db.select().from(actions).where(eq(actions.id, mine)))[0]?.executionStatus,
    ).toBe("NOT_STARTED");
  });

  it("without signing keys the route answers 503 and writes nothing", async () => {
    await budget(t.A);
    await allow(t.A);
    const id = await authorized(t.A, "p1");
    const r = await token(appWith(), await t.agentKey(t.A), id, "t1");
    expect(r.status).toBe(503);
    expect(await t.db.select().from(executionTokens)).toHaveLength(0);
    expect((await t.db.select().from(actions).where(eq(actions.id, id)))[0]?.executionStatus).toBe(
      "NOT_STARTED",
    );
  });
});

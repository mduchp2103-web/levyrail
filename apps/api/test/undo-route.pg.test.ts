// REAL POSTGRES, `POST /v1/actions/{id}/undo` (docs/api-spec-v1.md §4.1b, ADR-020 §3.5): what the
// route adds to `proposeUndo` (tested in packages/db/test/propose-undo.pg.test.ts): who may call it
// and with which role, the `Idempotency-Key` (an agent's `user:` refusal, a person's namespace and
// length), the claim of the key (one transaction with the proposal: a refusal leaves no claim), the
// kill switch of the calling key, the error mapping and the answer's contract. Tenants A and B, two
// sites each (and C, for tests that need fresh drafts), two agents each, owners with a person.
import { randomUUID } from "node:crypto";
import { Problem, type ProblemCode } from "@levyrail/contracts";
import { UndoActionResponse } from "@levyrail/contracts/api";
import {
  type CheckOutcome,
  actionAgents,
  actions,
  createApiKey,
  insertPolicyVersion,
  idempotencyKeys,
  jobs,
  recordVerification,
  setKillSwitch,
  users,
  withOrg,
} from "@levyrail/db";
import { and, eq, like, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { T0 } from "../../../packages/db/test/action-fixtures.js";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import {
  type Action,
  type UndoTenant,
  undoFixtures,
} from "../../../packages/db/test/undo-fixtures.js";
import {
  SESSION_COOKIE,
  csrfToken,
  newSessionSecret,
  sealSession,
} from "../src/auth/session-cookie.js";
import { createApp } from "../src/index.js";
import { PERSON_KEY_MAX, UNDO_OFFER_MS } from "../src/routes/undo.js";
import { PEPPER, call } from "./actions-harness.js";

const SECRET = "s".repeat(40);
const T1 = new Date(T0.getTime() + 1000);
const VERSION = "2027-03-04T09:00:00";
const CONTENT = "c".repeat(64);

interface Keys {
  /** A real agent key of the tenant's agent (not the original's key). */
  agent: { id: string; key: string };
  /** A real agent key of a second agent of the same org. */
  other: string;
  /** A human key of the owner. */
  owner: string;
  /** The owner: a user with a person (one without is a viewer, 0109). */
  ownerUser: string;
}

describePg("POST /v1/actions/{id}/undo (spec §4.1b, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: ReturnType<typeof createApp>;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B" | "C", UndoTenant & { k: Keys }>;
  let n = 0;

  /** A user of `org` with a person and `role` (`users` is append-only: the role is set here). */
  const personUser = async (org: string, role: string) => {
    const [person, user] = [randomUUID(), randomUUID()];
    await pgx.admin.execute(
      sql`insert into people (id, email) values (${person}::uuid, ${`undo-${user.slice(0, 8)}@example.com`})`,
    );
    await pgx.admin.execute(
      sql`insert into users (id, org_id, display_name, person_id, role) values (${user}::uuid, ${org}::uuid, 'Person', ${person}::uuid, ${role})`,
    );
    return { user, person };
  };

  const keysOf = async (t: UndoTenant): Promise<Keys> => {
    const agent = await createApiKey(pgx.admin, t.org, ["actions:write"], {
      pepper: PEPPER,
      agentId: t.agent,
    });
    const [a2] = await pgx.admin
      .insert(actionAgents)
      .values({ orgId: t.org, name: "second" })
      .returning();
    const other = await createApiKey(pgx.admin, t.org, ["actions:write"], {
      pepper: PEPPER,
      agentId: a2?.id ?? "",
    });
    const { user: ownerUser } = await personUser(t.org, "owner");
    const owner = await createApiKey(pgx.admin, t.org, ["approvals:decide"], {
      pepper: PEPPER,
      userId: ownerUser,
    });
    return {
      agent: { id: agent.id, key: agent.key },
      other: other.key,
      owner: owner.key,
      ownerUser,
    };
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = createApp({
      db: pgx.app,
      apiKey: { pepper: PEPPER },
      session: { sessionSecret: SECRET },
      logger: { error: () => undefined },
    });
    for (const name of ["A", "B", "C"] as const) {
      const t = await fx.undoTenant(`Ur${name}`);
      ten[name] = { ...t, k: await keysOf(t) };
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** The independent read of the original's post, then its verification run. */
  const readBack = async (t: UndoTenant, a: Action) => {
    const [j] = await withOrg(pgx.worker, t.org, (tx) =>
      tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId: a.id, runAfter: T0 })
        .returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the job was not claimed");
    const rest: CheckOutcome = {
      check: "rest_readback",
      result: "pass",
      evidence: {
        post_id: a.postId,
        status: "publish",
        modified_gmt: VERSION,
        content_hash: CONTENT,
        checks: { post_id: true, published: true, content: true },
      },
      checkedAt: T1,
    };
    const job = { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId: a.id };
    await withOrg(pgx.worker, t.org, (tx) => recordVerification(tx, job, [rest], T1));
  };
  /** A published, read-back original of `t`. */
  const published = async (t: UndoTenant): Promise<Action> => {
    const a = await fx.cmsOriginal(t, "SUCCEEDED");
    await readBack(t, a);
    return fx.read(a.id);
  };
  const undo = (key: string, id: string, idem?: string, body: unknown = {}) =>
    call(app, "POST", `/v1/actions/${id}/undo`, key, body, idem ?? `k${String(++n)}`);
  const problemOf = async (r: Response) => {
    const p: unknown = await r.json();
    expect(Problem.safeParse(p).success).toBe(true);
    return p as { code: ProblemCode; reason?: string; scope?: string; required_role?: string };
  };
  const claims = async (org: string) =>
    (
      await pgx.admin
        .select({ key: idempotencyKeys.key, state: idempotencyKeys.state })
        .from(idempotencyKeys)
        .where(and(eq(idempotencyKeys.orgId, org), like(idempotencyKeys.key, "user:%")))
    ).map((r) => `${r.key} ${r.state}`);
  const undoesOf = async (id: string) =>
    (await pgx.admin.select().from(actions).where(eq(actions.undoesActionId, id))).length;

  describe("an agent key", () => {
    it("proposes the undo of its own published post: 201 in the contract's shape; the same key replays 200 with the same body", async () => {
      const t = ten.A;
      const o = await published(t);
      const before = Date.now();
      const r = await undo(t.k.agent.key, o.id, "a-1", { summary: "wrong day" });
      expect(r.status).toBe(201);
      const body = UndoActionResponse.parse(await r.json());
      expect(body).toMatchObject({
        type: "cms.unpublish_post",
        execution_mode: "managed",
        undoes: o.id,
        policy: { decision: "REQUIRE_APPROVAL" },
      });
      // The offer lasts 7 days from the request, as the longest forward proposal (1 s slack).
      const exp = Date.parse(body.expires_at);
      expect(exp).toBeGreaterThanOrEqual(before + UNDO_OFFER_MS - 1000);
      expect(exp).toBeLessThanOrEqual(Date.now() + UNDO_OFFER_MS);
      const u = await fx.read(body.action_id);
      expect(u).toMatchObject({ orgId: t.org, idempotencyKey: "a-1", proposedByUserId: null });
      const again = await undo(t.k.agent.key, o.id, "a-1", { summary: "wrong day" });
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual(body);
      // An agent's key claims no row of the org-wide claim table (ADR-020 §2.1: that table is a
      // person's namespace); `actions`' unique (org, agent, key) serialises it.
      expect(
        await pgx.admin
          .select()
          .from(idempotencyKeys)
          .where(and(eq(idempotencyKeys.orgId, t.org), like(idempotencyKeys.key, "%a-1"))),
      ).toEqual([]);
      // Same key, other input: a mismatch; another key for the same original: undo_exists.
      const other = await undo(t.k.agent.key, o.id, "a-1", { summary: "another" });
      expect([other.status, (await problemOf(other)).code]).toEqual([
        409,
        "idempotency_key_mismatch",
      ]);
      const second = await undo(t.k.agent.key, o.id, "a-2");
      expect([second.status, (await problemOf(second)).code]).toEqual([409, "undo_exists"]);
      expect(await undoesOf(o.id)).toBe(1);
    });

    it("gets the generic 404 for another agent's, another org's or no action, and never not_undoable", async () => {
      const a = await published(ten.A);
      const failed = await fx.cmsOriginal(ten.A, "FAILED");
      const generic = async (r: Response) => {
        expect(r.status).toBe(404);
        return { ...(await problemOf(r)) };
      };
      const shapes = [
        await generic(await undo(ten.A.k.other, a.id)),
        await generic(await undo(ten.A.k.other, failed.id)),
        await generic(await undo(ten.B.k.agent.key, a.id)),
        await generic(await undo(ten.B.k.owner, a.id)),
        await generic(await undo(ten.A.k.agent.key, randomUUID())),
        await generic(await undo(ten.A.k.agent.key, "not-a-uuid")),
      ];
      // One body for all: no instance, no id (spec §3 "Generic 404").
      for (const s of shapes) expect(s).toEqual(shapes[0]);
      // B's person probed with a key: the refusal rolled its claim back.
      expect(await claims(ten.B.org)).not.toContainEqual(expect.stringMatching(/:k\d+ /));
      expect(await undoesOf(a.id)).toBe(0);
    });

    it("may not send a key that starts with user: (400, before any claim), nor none", async () => {
      const o = await published(ten.A);
      const before = await claims(ten.A.org);
      const r = await undo(ten.A.k.agent.key, o.id, `user:${ten.A.user}:x`);
      expect([r.status, (await problemOf(r)).code]).toEqual([400, "validation_failed"]);
      const none = await call(app, "POST", `/v1/actions/${o.id}/undo`, ten.A.k.agent.key, {});
      expect([none.status, (await problemOf(none)).code]).toEqual([400, "idempotency_key_missing"]);
      expect(await claims(ten.A.org)).toEqual(before);
      expect(await undoesOf(o.id)).toBe(0);
    });

    it("is refused by its own key's kill switch (scope only) with nothing written; a replay is still answered", async () => {
      const t = ten.B;
      const done = await published(t);
      const first = await undo(t.k.agent.key, done.id, "ks-replay");
      expect(first.status).toBe(201);
      const o = await published(t);
      const sw = (state: "on" | "off") =>
        setKillSwitch(pgx.app, t.org, {
          userId: t.user,
          scope: "api_key",
          apiKeyId: t.k.agent.id,
          state,
          reason: "stop",
        });
      await sw("on");
      try {
        const r = await undo(t.k.agent.key, o.id, "ks-1");
        const p = await problemOf(r);
        expect([r.status, p.code, p.scope]).toEqual([403, "kill_switch_active", "api_key"]);
        expect(await undoesOf(o.id)).toBe(0);
        expect((await claims(t.org)).filter((c) => c.includes(":ks-1"))).toEqual([]);
        const replay = await undo(t.k.agent.key, done.id, "ks-replay");
        expect(replay.status).toBe(200);
        // A person's credential of the same org is not under that key's switch.
        expect((await undo(t.k.owner, o.id, "ks-person")).status).toBe(201);
      } finally {
        await sw("off");
      }
    });
  });

  describe("a person", () => {
    it("with a human key proposes a managed undo in their own namespace; two people may use one key", async () => {
      const t = ten.A;
      const o1 = await published(t);
      const o2 = await published(t);
      const { user: user2 } = await personUser(t.org, "approver");
      const k2 = await createApiKey(pgx.admin, t.org, ["approvals:decide"], {
        pepper: PEPPER,
        userId: user2,
      });
      const r1 = await undo(t.k.owner, o1.id, "same");
      const r2 = await undo(k2.key, o2.id, "same");
      expect([r1.status, r2.status]).toEqual([201, 201]);
      const u1 = await fx.read(UndoActionResponse.parse(await r1.json()).action_id);
      const u2 = await fx.read(UndoActionResponse.parse(await r2.json()).action_id);
      expect(u1).toMatchObject({
        proposedByUserId: t.k.ownerUser,
        idempotencyKey: `user:${t.k.ownerUser}:same`,
      });
      expect(u2).toMatchObject({
        proposedByUserId: user2,
        idempotencyKey: `user:${user2}:same`,
      });
      // The claimed key is the stored one (ADR-020 §2.1), completed, with ids only.
      const [row] = await pgx.admin
        .select()
        .from(idempotencyKeys)
        .where(eq(idempotencyKeys.key, `user:${t.k.ownerUser}:same`));
      expect([row?.state, row?.responseBody]).toEqual(["completed", { action_id: u1.id }]);
      // One person, one key, another original: a mismatch, not a second undo.
      const o3 = await published(t);
      const again = await undo(t.k.owner, o3.id, "same");
      expect([again.status, (await problemOf(again)).code]).toEqual([
        409,
        "idempotency_key_mismatch",
      ]);
      expect(await undoesOf(o3.id)).toBe(0);
    });

    it(`sends a key of 1 to ${String(PERSON_KEY_MAX)} characters`, async () => {
      const o = await published(ten.B);
      const long = await undo(ten.B.k.owner, o.id, "x".repeat(PERSON_KEY_MAX + 1));
      expect([long.status, (await problemOf(long)).code]).toEqual([400, "validation_failed"]);
      expect(await undoesOf(o.id)).toBe(0);
      expect((await undo(ten.B.k.owner, o.id, "y".repeat(PERSON_KEY_MAX))).status).toBe(201);
    });

    it("below approver is 403 insufficient_role naming approver; nothing is read or written", async () => {
      const t = ten.B;
      const o = await published(t);
      const { user: viewer } = await personUser(t.org, "viewer");
      const vk = await createApiKey(pgx.admin, t.org, ["approvals:decide"], {
        pepper: PEPPER,
        userId: viewer,
      });
      const r = await undo(vk.key, o.id, "v-1");
      const p = await problemOf(r);
      expect([r.status, p.code, p.required_role]).toEqual([403, "insufficient_role", "approver"]);
      // Before the lookup: the same answer for an id that does not exist.
      expect((await undo(vk.key, randomUUID(), "v-2")).status).toBe(403);
      expect(await undoesOf(o.id)).toBe(0);
    });

    it("a personless user's key (a viewer, 0109) gets the same 403 for another org's action and a missing id", async () => {
      const [u] = await pgx.admin
        .insert(users)
        .values({ orgId: ten.B.org, displayName: "No person" })
        .returning();
      const k = await createApiKey(pgx.admin, ten.B.org, ["approvals:decide"], {
        pepper: PEPPER,
        userId: u?.id ?? "",
      });
      const foreign = await undo(k.key, (await published(ten.C)).id, "np-1");
      const missing = await undo(k.key, randomUUID(), "np-2");
      expect([foreign.status, missing.status]).toEqual([403, 403]);
      const [ft, mt] = [await foreign.text(), await missing.text()];
      expect(JSON.parse(ft)).toMatchObject({
        code: "insufficient_role",
        required_role: "approver",
      });
      // Byte-identical once the request's own path (`instance`) is left out.
      const strip = (t: string) => {
        const o = JSON.parse(t) as Record<string, unknown>;
        delete o["instance"];
        return JSON.stringify(o);
      };
      expect(strip(ft)).toBe(strip(mt));
    });

    it("with a session needs its CSRF token, then proposes as the session's user", async () => {
      const t = ten.A;
      const o = await published(t);
      const id = randomUUID();
      const { secret, secretHash } = newSessionSecret();
      const { user, person } = await personUser(t.org, "approver");
      await pgx.admin.execute(sql`
        insert into sessions (id, org_id, user_id, person_id, secret_hash, ip_hmac, created_at, expires_at)
        select ${id}::uuid, ${t.org}::uuid, ${user}::uuid, ${person}::uuid, ${secretHash}, ${"0".repeat(64)},
               x.c, x.c + interval '8 hours' from (select clock_timestamp() as c) x`);
      const cookie = `${SESSION_COOKIE}=${sealSession(SECRET, id, secret)}`;
      const send = (csrf: string | null) =>
        app.request(`/v1/actions/${o.id}/undo`, {
          method: "POST",
          headers: {
            Cookie: cookie,
            "Content-Type": "application/json",
            "Idempotency-Key": '"s-1"',
            ...(csrf === null ? {} : { "X-CSRF-Token": csrf }),
          },
          body: "{}",
        });
      const refused = await send(null);
      expect([refused.status, (await problemOf(refused)).code]).toEqual([403, "csrf_failed"]);
      expect(await undoesOf(o.id)).toBe(0);
      const ok = await send(csrfToken(SECRET, id));
      expect(ok.status).toBe(201);
      const u = await fx.read(UndoActionResponse.parse(await ok.json()).action_id);
      expect(u).toMatchObject({ proposedByUserId: user, idempotencyKey: `user:${user}:s-1` });
    });
  });

  describe("refusals", () => {
    it("answer not_undoable with its reason, and leave no claim behind: the same key works once the original can be undone", async () => {
      const t = ten.A;
      const notRun = await fx.cmsOriginal(t, "UNKNOWN");
      const r1 = await undo(t.k.agent.key, notRun.id, "r-1");
      const p1 = await problemOf(r1);
      expect([r1.status, p1.code, p1.reason]).toEqual([
        409,
        "not_undoable",
        "execution_not_succeeded",
      ]);
      const unread = await fx.cmsOriginal(t, "SUCCEEDED");
      const r2 = await undo(t.k.agent.key, unread.id, "r-2");
      const p2 = await problemOf(r2);
      expect([r2.status, p2.code, p2.reason]).toEqual([409, "not_undoable", "no_known_target"]);
      expect((await claims(t.org)).filter((c) => /:r-[12] /.test(c))).toEqual([]);
      // The read arrives; the same key now proposes (the refusal stored nothing).
      await readBack(t, unread);
      expect((await undo(t.k.agent.key, unread.id, "r-2")).status).toBe(201);
    });

    it("refuse an unknown field or a summary on two lines (400) before the lookup", async () => {
      const o = await published(ten.B);
      for (const body of [{ summary: "a", extra: 1 }, { summary: "two\nlines" }]) {
        const r = await undo(ten.B.k.agent.key, o.id, undefined, body);
        expect([r.status, (await problemOf(r)).code]).toEqual([400, "validation_failed"]);
      }
      expect(await undoesOf(o.id)).toBe(0);
    });
  });

  describe("review additions", () => {
    it("a person's replay after the claim's 24 hours is answered under their key's switch; a new undo is not", async () => {
      const t = ten.B;
      const o = await published(t);
      const first = await undo(t.k.owner, o.id, "late-1");
      expect(first.status).toBe(201);
      const firstBody: unknown = await first.json();
      const [hk] = await queryRows<{ id: string }>(
        pgx.admin,
        sql`select id from api_keys where user_id = ${t.k.ownerUser}::uuid`,
      );
      const later = createApp({
        db: pgx.app,
        apiKey: { pepper: PEPPER },
        logger: { error: () => undefined },
        now: () => new Date(Date.now() + 25 * 3_600_000),
      });
      const sw = (state: "on" | "off") =>
        setKillSwitch(pgx.app, t.org, {
          userId: t.user,
          scope: "api_key",
          apiKeyId: hk?.id ?? "",
          state,
          reason: "stop",
        });
      await sw("on");
      try {
        const replay = await call(
          later,
          "POST",
          `/v1/actions/${o.id}/undo`,
          t.k.owner,
          {},
          "late-1",
        );
        expect(replay.status).toBe(200);
        expect(await replay.json()).toEqual(firstBody);
        const o2 = await published(t);
        const fresh = await call(
          later,
          "POST",
          `/v1/actions/${o2.id}/undo`,
          t.k.owner,
          {},
          "late-2",
        );
        const p = await problemOf(fresh);
        expect([fresh.status, p.code, p.scope]).toEqual([403, "kill_switch_active", "api_key"]);
        expect(await undoesOf(o2.id)).toBe(0);
        expect((await claims(t.org)).filter((c) => c.includes(":late-2"))).toEqual([]);
      } finally {
        await sw("off");
      }
    });

    it("concurrency: one person's key sent twice at once is one undo (201 and 200); two keys at once for one original are 201 and undo_exists", async () => {
      const t = ten.A;
      const o = await published(t);
      const both = await Promise.all([undo(t.k.owner, o.id, "c-1"), undo(t.k.owner, o.id, "c-1")]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
      const ids = await Promise.all(
        both.map(async (r) => UndoActionResponse.parse(await r.json()).action_id),
      );
      expect(ids[0]).toBe(ids[1]);
      expect(await undoesOf(o.id)).toBe(1);
      expect(await claims(t.org)).toContain(`user:${t.k.ownerUser}:c-1 completed`);
      const o2 = await published(t);
      const two = await Promise.all([
        undo(t.k.agent.key, o2.id, "c-2"),
        undo(t.k.agent.key, o2.id, "c-3"),
      ]);
      const outcome = await Promise.all(
        two.map(async (r) => (r.status === 201 ? 201 : (await problemOf(r)).code)),
      );
      expect(outcome.sort()).toEqual([201, "undo_exists"].sort());
      expect(await undoesOf(o2.id)).toBe(1);
    });

    it("a person and a delegated original: not_undoable, agent_must_propose", async () => {
      const d = await fx.delegated(ten.B, {}, "succeeded");
      const r = await undo(ten.B.k.owner, d.id, "d-1");
      const p = await problemOf(r);
      expect([r.status, p.code, p.reason]).toEqual([409, "not_undoable", "agent_must_propose"]);
      expect(await undoesOf(d.id)).toBe(0);
    });

    it("a sandbox key of the same agent gets the generic 404 for a real action", async () => {
      const t = ten.C;
      const o = await published(t);
      const sbx = await createApiKey(pgx.admin, t.org, ["actions:write"], {
        pepper: PEPPER,
        agentId: t.agent,
        sandbox: true,
      });
      const r = await undo(sbx.key, o.id, "sb-1");
      expect([r.status, (await problemOf(r)).code]).toEqual([404, "not_found"]);
      expect(await undoesOf(o.id)).toBe(0);
    });

    it("scope: an agent key without actions:write is 403 forbidden_scope", async () => {
      const t = ten.B;
      const o = await published(t);
      const ro = await createApiKey(pgx.admin, t.org, ["actions:read"], {
        pepper: PEPPER,
        agentId: t.agent,
      });
      const r = await undo(ro.key, o.id, "sc-1");
      expect([r.status, (await problemOf(r)).code]).toEqual([403, "forbidden_scope"]);
      expect(await undoesOf(o.id)).toBe(0);
    });

    it("the org's switch refuses a person too, with its scope", async () => {
      const t = ten.B;
      const o = await published(t);
      const sw = (state: "on" | "off") =>
        setKillSwitch(pgx.app, t.org, {
          userId: t.user,
          scope: "org",
          apiKeyId: null,
          state,
          reason: "stop",
        });
      await sw("on");
      try {
        const r = await undo(t.k.owner, o.id, "org-1");
        const p = await problemOf(r);
        expect([r.status, p.code, p.scope]).toEqual([403, "kill_switch_active", "org"]);
        expect(await undoesOf(o.id)).toBe(0);
      } finally {
        await sw("off");
      }
    });

    it("quota: an org with no actions left is 429 quota_exceeded with Retry-After; nothing is written", async () => {
      const t = ten.C;
      const o = await published(t);
      const none = createApp({
        db: pgx.app,
        apiKey: { pepper: PEPPER },
        logger: { error: () => undefined },
        dailyActionLimit: 0,
      });
      const r = await call(none, "POST", `/v1/actions/${o.id}/undo`, t.k.agent.key, {}, "q-1");
      expect([r.status, (await problemOf(r)).code]).toEqual([429, "quota_exceeded"]);
      expect(Number(r.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await undoesOf(o.id)).toBe(0);
    });

    it("policy: a DENY on cms.unpublish_post is a 201 with decision DENY", async () => {
      const t = await fx.undoTenant("UrPolicy");
      const k = await keysOf(t);
      const o = await published(t);
      await withOrg(pgx.app, t.org, (tx) =>
        insertPolicyVersion(tx, {
          orgId: t.org,
          document: {
            schema: "levyrail.policy.v1",
            default: "REQUIRE_APPROVAL",
            rules: [
              { id: "no-undo", effect: "DENY", when: { action_type: ["cms.unpublish_post"] } },
            ],
          },
          documentHash: "d".repeat(64),
          createdByUserId: t.user,
        }),
      );
      const r = await undo(k.agent.key, o.id, "pd-1");
      expect(r.status).toBe(201);
      const body = UndoActionResponse.parse(await r.json());
      expect(body.policy.decision).toBe("DENY");
      expect((await fx.read(body.action_id)).authorizationStatus).toBe("DENIED");
    });
  });
});

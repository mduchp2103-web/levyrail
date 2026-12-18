// REAL POSTGRES: proposing the undo of a published post (ADR-020 §2, §3.1, §3.4, §3.5; §5 tests 9,
// 10, 11 (the namespace) and D-u2; levyrail-ops #4 7840379117). Tenants A and B, each with two
// sites, an agent with two keys, an owner and a second user. The original is a managed
// `cms.publish_post` that SUCCEEDED and was read back; the undo is built from it, never from input.
// (1b nit: `sandbox` follows the key, so the agent's sandbox key finds no real original here, and
// the scope check of 0146 covers the copied flag.)
import { CMS_UNPUBLISH_SCHEMA, cmsUnpublishSnapshot } from "@levyrail/contracts";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  KillSwitchActive,
  type ProposeUndoInput,
  type UndoPrincipal,
  actionEvents,
  actionSnapshots,
  actions,
  insertPolicyVersion,
  jobs,
  modelOperations,
  proposeUndo,
  readActionsForPreview,
  recordVerification,
  setKillSwitch,
  users,
  withOrg,
} from "../src/index.js";
import { T0, authorize, hex, queue, workflow } from "./action-fixtures.js";
import type { Db } from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { type Action, HOUR, type UndoTenant, undoFixtures } from "./undo-fixtures.js";

const T1 = new Date(T0.getTime() + 1000);
const NOW = new Date(Date.now());
const VERSION = "2027-03-04T09:00:00";
const CONTENT = "c".repeat(64);

describePg("proposing the undo of a published post (real Postgres)", () => {
  let pgx: FreshPostgres;
  const fx = undoFixtures(() => pgx);
  const ten = {} as Record<"A" | "B", UndoTenant>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    ten.A = await fx.undoTenant("PuA");
    ten.B = await fx.undoTenant("PuB");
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
    const page: CheckOutcome = {
      check: "public_url",
      result: "pass",
      addressClass: "public",
      evidence: { url: "https://alpha.example/p/1" },
      checkedAt: T1,
    };
    const job = { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId: a.id };
    await withOrg(pgx.worker, t.org, (tx) => recordVerification(tx, job, [rest, page], T1));
  };
  /** A published, read-back original of `t`. */
  const published = async (t: UndoTenant): Promise<Action> => {
    const a = await fx.cmsOriginal(t, "SUCCEEDED");
    await readBack(t, a);
    return fx.read(a.id);
  };
  const agent = (t: UndoTenant): UndoPrincipal => ({
    kind: "agent",
    orgId: t.org,
    agentId: t.agent,
  });
  const person = (t: UndoTenant, userId = t.user): UndoPrincipal => ({
    kind: "person",
    orgId: t.org,
    userId,
  });
  const input = (a: Action, k: string, over: Partial<ProposeUndoInput> = {}): ProposeUndoInput => ({
    actionId: a.id,
    idempotencyKey: k,
    summary: "wrong day",
    expiresAt: new Date(NOW.getTime() + HOUR),
    ...over,
  });
  const undo = (t: UndoTenant, p: UndoPrincipal, i: ProposeUndoInput) =>
    withOrg(pgx.app, t.org, (tx) => proposeUndo(tx, p, i, NOW));
  /** The text of a drizzle `sql` value, enough to tell one statement from another. */
  const sqlText = (q: unknown): string =>
    ((q as { queryChunks?: unknown[] }).queryChunks ?? [])
      .map((c) => ((c as { value?: unknown } | null)?.value ?? []) as unknown)
      .flat()
      .filter((x): x is string => typeof x === "string")
      .join("");
  const events = async (id: string) =>
    (await pgx.admin.select().from(actionEvents).where(eq(actionEvents.actionId, id))).length;
  const refused = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      const x = e as { code?: string; reason?: string; scope?: string };
      return [
        x.code ?? (e instanceof KillSwitchActive ? "kill_switch" : "error"),
        x.reason ?? x.scope ?? null,
      ];
    }
    return ["proposed", null];
  };

  it("an agent undoes its own published post: the undo is built from the original and its read (test 10); nothing changes on the original (test 9)", async () => {
    const o = await published(ten.A);
    const b = await published(ten.B);
    const before = { row: await fx.read(o.id), events: await events(o.id) };
    const r = await undo(ten.A, agent(ten.A), input(o, "u1"));
    expect(r).toMatchObject({ created: true, decision: "REQUIRE_APPROVAL" });
    const u = await fx.read(r.actionId);
    expect(u).toMatchObject({
      orgId: ten.A.org,
      type: "cms.unpublish_post",
      agentId: o.agentId,
      apiKeyId: o.apiKeyId,
      sandbox: false,
      executionMode: "managed",
      targetKind: "cms_post",
      workflowId: o.workflowId,
      siteId: o.siteId,
      postId: o.postId,
      draftVersion: VERSION,
      sourceDraftDigest: o.sourceDraftDigest,
      undoesActionId: o.id,
      proposedByUserId: null,
      idempotencyKey: "u1",
      authorizationStatus: "PENDING",
      executionStatus: "NOT_STARTED",
      snapshotSchema: CMS_UNPUBLISH_SCHEMA,
    });
    const want = cmsUnpublishSnapshot({
      org_id: ten.A.org,
      agent_id: o.agentId,
      site_id: o.siteId ?? "",
      post_id: o.postId ?? "",
      undoes_action_id: o.id,
      original_snapshot_hash: o.snapshotHash,
      target_state: { status: "publish", modified_gmt: VERSION, content_hash: CONTENT },
      summary: "wrong day",
      expires_at: input(o, "u1").expiresAt.toISOString(),
    });
    expect(u.snapshotHash).toBe(want.hash);
    const [snap] = await pgx.admin
      .select()
      .from(actionSnapshots)
      .where(eq(actionSnapshots.actionId, u.id));
    expect(snap?.content).toEqual(want.snapshot);
    // §2.7: no event and no column of the original changes; B's action is untouched.
    expect({ row: await fx.read(o.id), events: await events(o.id) }).toEqual(before);
    expect(await events(b.id)).toBeGreaterThan(0);
    expect((await fx.read(b.id)).executionStatus).toBe("SUCCEEDED");
    // Replay: the same key and input is the first answer; another input is a conflict.
    expect(await undo(ten.A, agent(ten.A), input(o, "u1"))).toEqual({ ...r, created: false });
    expect(await refused(undo(ten.A, agent(ten.A), input(o, "u1", { summary: "other" })))).toEqual([
      "idempotency_conflict",
      null,
    ]);
    // The same agent's sandbox key with the same key and input is not answered with the real undo.
    const sbx: UndoPrincipal = {
      kind: "agent",
      orgId: ten.A.org,
      agentId: ten.A.agent,
      sandbox: true,
    };
    expect(await refused(undo(ten.A, sbx, input(o, "u1")))).toEqual(["not_found", null]);
    // A second key for the same original: the live undo answers (§2.3). It is still open on the
    // post, so the open-per-post index meets it first and the live undo is named.
    expect(await refused(undo(ten.A, agent(ten.A), input(o, "u2")))).toEqual(["undo_exists", null]);
    // Expiry: not in the past, not past the org's limit; neither is written.
    const late = {
      expiresAt: new Date(NOW.getTime() + 2 * HOUR),
      maxExpiresAt: new Date(NOW.getTime() + HOUR),
    };
    const b2 = await published(ten.B);
    expect(await refused(undo(ten.B, agent(ten.B), input(b2, "e1", { expiresAt: NOW })))).toEqual([
      "expired",
      null,
    ]);
    expect(await refused(undo(ten.B, agent(ten.B), input(b2, "e2", late)))).toEqual([
      "expired",
      null,
    ]);
    expect(
      (await pgx.admin.select().from(actions).where(eq(actions.undoesActionId, b2.id))).length,
    ).toBe(0);
  });

  it("the undo stores its type's plan, rest_readback only; a forward publish keeps the default", async () => {
    for (const t of [ten.A, ten.B]) {
      const o = await published(t);
      const r = await undo(t, agent(t), input(o, `plan-${t.org}`));
      expect((await fx.read(r.actionId)).plannedChecks).toEqual(["rest_readback"]);
      expect((await fx.read(o.id)).plannedChecks).toBeNull();
    }
  });

  it("a closed undo that is still live: its own index (0146) answers undo_exists", async () => {
    const t = await fx.undoTenant("PuLive");
    const o = await published(t);
    const r = await undo(t, agent(t), input(o, "l1"));
    const u = await fx.read(r.actionId);
    await withOrg(pgx.app, t.org, async (tx) => {
      await authorize(tx, t, u);
      await queue(tx, t, u);
    });
    await fx.event(t, u.id, "execution", "QUEUED", "DISPATCHING");
    await fx.event(t, u.id, "execution", "DISPATCHING", "SUCCEEDED");
    expect((await fx.read(u.id)).executionStatus).toBe("SUCCEEDED");
    expect(await refused(undo(t, agent(t), input(o, "l2")))).toEqual(["undo_exists", null]);
    expect(await refused(undo(t, person(t), input(o, "l3")))).toEqual(["undo_exists", null]);
    // A live undo closed between the checks and the insert: its own index answers, by name.
    const o2 = await published(t);
    const close = async (id: string) => {
      const x = await fx.read(id);
      await withOrg(pgx.app, t.org, async (tx) => {
        await authorize(tx, t, x);
        await queue(tx, t, x);
      });
      await fx.event(t, id, "execution", "QUEUED", "DISPATCHING");
      await fx.event(t, id, "execution", "DISPATCHING", "SUCCEEDED");
    };
    let raced = false;
    const between = (db: Db): Db =>
      new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "transaction")
            return (fn: (inner: Db) => Promise<unknown>, ...rest: unknown[]) =>
              (target.transaction as (...a: unknown[]) => Promise<unknown>)(
                (inner: Db) => fn(between(inner)),
                ...rest,
              );
          if (prop === "execute")
            return async (...args: unknown[]) => {
              if (!raced && sqlText(args[0]).includes("clock_timestamp")) {
                raced = true;
                await close((await undo(t, agent(t), input(o2, "l5"))).actionId);
              }
              return (target.execute as (...a: unknown[]) => Promise<unknown>)(...args);
            };
          const v: unknown = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? (v.bind(target) as unknown) : v;
        },
      });
    expect(
      await refused(
        withOrg(pgx.app, t.org, (tx) => proposeUndo(between(tx), agent(t), input(o2, "l6"), NOW)),
      ),
    ).toEqual(["undo_exists", null]);
    expect(raced).toBe(true);
    // §2.2 item 4 comes before item 5: erased after its undo, the org is told of the live undo.
    await pgx.adminPool.query(
      `with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-' || $1 || '@example.test') returning id),
            r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                  select gen_random_uuid(), p.id, array[$1]::uuid[], $2, 'op', 'asked', '{}'::jsonb from p returning id)
       insert into org_content_erasures (org_id, erased_at, erasure_request_id)
       select $1::uuid, now(), r.id from r`,
      [t.org, "ee".repeat(32)],
    );
    expect(await refused(undo(t, agent(t), input(o, "l4")))).toEqual(["undo_exists", null]);
  });

  it("not found: another org's action, another agent's, or a real action for a sandbox key", async () => {
    const o = await published(ten.A);
    // B's agent and B's person name A's action: not found (the credential's org, §2.1).
    expect(await refused(undo(ten.B, agent(ten.B), input(o, "n1")))).toEqual(["not_found", null]);
    expect(await refused(undo(ten.B, person(ten.B), input(o, "n2")))).toEqual(["not_found", null]);
    // Another agent of the same org.
    const other: UndoPrincipal = { kind: "agent", orgId: ten.A.org, agentId: crypto.randomUUID() };
    expect(await refused(undo(ten.A, other, input(o, "n3")))).toEqual(["not_found", null]);
    // The same agent's sandbox key never reaches a real action (ADR-014).
    const sbx: UndoPrincipal = {
      kind: "agent",
      orgId: ten.A.org,
      agentId: ten.A.agent,
      sandbox: true,
    };
    expect(await refused(undo(ten.A, sbx, input(o, "n4")))).toEqual(["not_found", null]);
    expect(
      (await pgx.admin.select().from(actions).where(eq(actions.undoesActionId, o.id))).length,
    ).toBe(0);
  });

  it("a person: an approving role proposes with a key of its own namespace (test 11); a viewer cannot; a delegated original needs its agent", async () => {
    const o = await published(ten.B);
    // The agent's key and the person's are the same text, in two namespaces.
    const byAgent = await undo(ten.B, agent(ten.B), input(o, "same"));
    const shared = await published(ten.B);
    const sharedEvents = await events(shared.id);
    const byPerson = await undo(ten.B, person(ten.B), input(shared, "same"));
    expect(byPerson.created).toBe(true);
    expect(await events(shared.id)).toBe(sharedEvents);
    expect(byPerson.actionId).not.toBe(byAgent.actionId);
    const p = await fx.read(byPerson.actionId);
    expect([p.proposedByUserId, p.idempotencyKey, p.agentId, p.apiKeyId]).toEqual([
      ten.B.user,
      `user:${ten.B.user}:same`,
      shared.agentId,
      shared.apiKeyId,
    ]);
    // The agent's replay of "same" is its own action, the person's is the person's.
    expect((await undo(ten.B, agent(ten.B), input(o, "same"))).actionId).toBe(byAgent.actionId);
    expect((await undo(ten.B, person(ten.B), input(shared, "same"))).actionId).toBe(
      byPerson.actionId,
    );
    expect(
      await refused(undo(ten.B, person(ten.B), input(shared, "same", { summary: "other" }))),
    ).toEqual(["idempotency_conflict", null]);
    // A viewer may not propose (ADR-017 §2.6), checked here, not only in the route.
    await pgx.admin.update(users).set({ role: "viewer" }).where(eq(users.id, ten.B.user2));
    const v = await published(ten.B);
    expect(await refused(undo(ten.B, person(ten.B, ten.B.user2), input(v, "v1")))).toEqual([
      "forbidden",
      null,
    ]);
    // A user of another org is not a member here.
    expect(await refused(undo(ten.B, person(ten.B, ten.A.user), input(v, "v2")))).toEqual([
      "forbidden",
      null,
    ]);
    // A delegated original: the person is told to ask the agent; the agent is told there is no reverse.
    const d = await fx.delegated(ten.B, {}, "succeeded");
    expect(await refused(undo(ten.B, person(ten.B), input(d, "d1")))).toEqual([
      "not_undoable",
      "agent_must_propose",
    ]);
    expect(await refused(undo(ten.B, agent(ten.B), input(d, "d2")))).toEqual([
      "not_undoable",
      "type_has_no_undo",
    ]);
    // agent_must_propose comes before the §2.2 reasons: a failed delegated original says so too.
    const f = await fx.delegated(ten.A, {}, "failed");
    expect(await refused(undo(ten.A, person(ten.A), input(f, "d3")))).toEqual([
      "not_undoable",
      "agent_must_propose",
    ]);
    expect(await refused(undo(ten.A, agent(ten.A), input(f, "d4")))).toEqual([
      "not_undoable",
      "execution_not_succeeded",
    ]);
  });

  it("not undoable: not SUCCEEDED, an undo itself, no known target (§3.4 order); a busy post is target_busy", async () => {
    const t = ten.A;
    const queued = await fx.cmsOriginal(t, "QUEUED");
    expect(await refused(undo(t, agent(t), input(queued, "r1")))).toEqual([
      "not_undoable",
      "execution_not_succeeded",
    ]);
    const unread = await fx.cmsOriginal(t, "SUCCEEDED");
    expect(await refused(undo(t, agent(t), input(unread, "r2")))).toEqual([
      "not_undoable",
      "no_known_target",
    ]);
    // An undo that itself SUCCEEDED.
    const o = await published(t);
    const u = await fx.read((await undo(t, agent(t), input(o, "r3"))).actionId);
    await withOrg(pgx.app, t.org, async (tx) => {
      await authorize(tx, t, u);
      await queue(tx, t, u);
    });
    await fx.event(t, u.id, "execution", "QUEUED", "DISPATCHING");
    await fx.event(t, u.id, "execution", "DISPATCHING", "SUCCEEDED");
    expect(await refused(undo(t, agent(t), input(await fx.read(u.id), "r4")))).toEqual([
      "not_undoable",
      "is_undo",
    ]);
    // Another action open on the original's post: the undo cannot be inserted (§2.1).
    const busy = await published(t);
    await withOrg(pgx.app, t.org, (tx) =>
      tx.insert(actions).values({
        orgId: t.org,
        workflowId: busy.workflowId,
        type: "cms.publish_post",
        agentId: busy.agentId,
        apiKeyId: busy.apiKeyId,
        idempotencyKey: "open-on-post",
        fingerprint: hex("open-on-post"),
        siteId: busy.siteId,
        postId: busy.postId,
        draftVersion: VERSION,
        sourceDraftDigest: busy.sourceDraftDigest,
        snapshotSchema: "levyrail.cms_publish.v1",
        snapshotHash: hex("open-on-post"),
        expiresAt: new Date(T0.getTime() + HOUR),
      }),
    );
    expect(await refused(undo(t, agent(t), input(busy, "r5")))).toEqual(["target_busy", null]);
  });

  it("D-u2: the kill switch of the org or of the original's key stops an undo, also a person's", async () => {
    const t = ten.B;
    // A managed publish carries the key that proposed it (propose.ts); the fixture leaves it out,
    // so this original is the fixture's row with the key, brought the same way to SUCCEEDED.
    const k0 = await withOrg(pgx.app, t.org, async (tx) => {
      const k = fx.key("ck");
      const w = await workflow(tx, t, k);
      const [row] = await tx
        .insert(actions)
        .values({
          orgId: t.org,
          workflowId: w.id,
          type: "cms.publish_post",
          agentId: t.agent,
          apiKeyId: t.keys[0],
          idempotencyKey: k,
          fingerprint: hex(k),
          siteId: t.site,
          postId: w.postId,
          draftVersion: "2027-03-04T09:00:00",
          sourceDraftDigest: hex("draft"),
          snapshotSchema: "levyrail.cms_publish.v1",
          snapshotHash: hex(`keyed:${k}`),
          expiresAt: new Date(T0.getTime() + HOUR),
        })
        .returning();
      if (row === undefined) throw new Error("no row");
      await authorize(tx, t, row);
      await queue(tx, t, row);
      return row;
    });
    await fx.event(t, k0.id, "execution", "QUEUED", "DISPATCHING");
    await fx.event(t, k0.id, "execution", "DISPATCHING", "SUCCEEDED");
    await readBack(t, await fx.read(k0.id));
    const o = await fx.read(k0.id);
    expect(o.apiKeyId).toBe(t.keys[0]);
    const sw = (scope: "org" | "api_key", state: "on" | "off") =>
      setKillSwitch(pgx.app, t.org, {
        userId: t.user,
        scope,
        apiKeyId: scope === "api_key" ? o.apiKeyId : null,
        state,
        reason: "stop",
      });
    await sw("api_key", "on");
    expect(await refused(undo(t, person(t), input(o, "k1")))).toEqual(["kill_switch", "api_key"]);
    expect(await refused(undo(t, agent(t), input(o, "k2")))).toEqual(["kill_switch", "api_key"]);
    await sw("api_key", "off");
    await sw("org", "on");
    expect(await refused(undo(t, agent(t), input(o, "k3")))).toEqual(["kill_switch", "org"]);
    // Org A is not stopped by B's switch.
    const a = await published(ten.A);
    expect((await undo(ten.A, agent(ten.A), input(a, "k4"))).created).toBe(true);
    await sw("org", "off");
    expect((await undo(t, agent(t), input(o, "k5"))).created).toBe(true);
  });

  it("the cost and quota path of a forward publish: no budget row, one quota unit; a replay or a refusal takes none; a used-up quota refuses", async () => {
    const t = await fx.undoTenant("PuQuota");
    const counts = async () =>
      queryRows<{ ops: string; held: string; used: string }>(
        pgx.admin,
        sql`select (select count(*) from model_operations where org_id = ${t.org})::text as ops,
          (select count(*) from cost_reservations where org_id = ${t.org})::text as held,
          (select coalesce(sum(actions), 0) from org_daily_usage where org_id = ${t.org})::text as used`,
      );
    const o = await published(t);
    const before = await counts();
    const r = await undo(t, agent(t), input(o, "q1", { dailyActionLimit: 10_000 }));
    expect(await counts()).toEqual([{ ...before[0], used: String(Number(before[0]?.used) + 1) }]);
    expect(
      await pgx.admin
        .select()
        .from(modelOperations)
        .where(eq(modelOperations.actionId, r.actionId)),
    ).toEqual([]);
    const after = await counts();
    // A replay and a refused undo (a second key while one is live) take no unit.
    await undo(t, agent(t), input(o, "q1", { dailyActionLimit: 10_000 }));
    expect(await refused(undo(t, agent(t), input(o, "q2", { dailyActionLimit: 10_000 })))).toEqual([
      "undo_exists",
      null,
    ]);
    expect(await counts()).toEqual(after);
    const o2 = await published(t);
    expect(await refused(undo(t, agent(t), input(o2, "q3", { dailyActionLimit: 0 })))).toEqual([
      "quota_exceeded",
      null,
    ]);
    expect(await counts()).toEqual(after);
  });

  it("policy: the undo is decided as cms.unpublish_post; ALLOW becomes REQUIRE_APPROVAL with its rules kept; DENY closes it (§2.4, D-u2)", async () => {
    const t = await fx.undoTenant("PuPolicy");
    let n = 0;
    const policy = (rules: unknown[]) =>
      withOrg(pgx.app, t.org, (tx) =>
        insertPolicyVersion(tx, {
          orgId: t.org,
          document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules },
          documentHash: hex(`policy:PuPolicy:${++n}`),
          createdByUserId: t.user,
        }),
      );
    const rule = (id: string, effect: string, type: string) => ({
      id,
      effect,
      when: { action_type: [type] },
    });
    // The originals first: the fixture's rows carry no policy version.
    const [o1, o2, o3] = [await published(t), await published(t), await published(t)];
    // A rule on the forward type does not decide the undo, and the reverse.
    await policy([rule("no-publish", "DENY", "cms.publish_post")]);
    const r1 = await undo(t, agent(t), input(o1, "p1"));
    expect(r1.decision).toBe("REQUIRE_APPROVAL");
    expect((await fx.read(r1.actionId)).policyMatchedRules).toEqual([]);
    // ALLOW on the undo's type: still approval, the matched rule kept.
    const v = await policy([rule("allow-undo", "ALLOW", "cms.unpublish_post")]);
    const r2 = await undo(t, agent(t), input(o2, "p2"));
    const u2 = await fx.read(r2.actionId);
    expect(r2.decision).toBe("REQUIRE_APPROVAL");
    expect([
      u2.policyDecision,
      u2.policyVersion,
      u2.authorizationStatus,
      u2.policyMatchedRules,
    ]).toEqual(["REQUIRE_APPROVAL", v.version, "PENDING", ["allow-undo"]]);
    // DENY on the undo's type: closed in the same transaction, with its event.
    await policy([rule("no-undo", "DENY", "cms.unpublish_post")]);
    const before = await events(o3.id);
    const r3 = await undo(t, agent(t), input(o3, "p3"));
    const u3 = await fx.read(r3.actionId);
    expect(r3.decision).toBe("DENY");
    expect([u3.policyDecision, u3.authorizationStatus, u3.policyMatchedRules]).toEqual([
      "DENY",
      "DENIED",
      ["no-undo"],
    ]);
    expect(u3.closedAt).not.toBeNull();
    const denied = await pgx.admin
      .select()
      .from(actionEvents)
      .where(and(eq(actionEvents.actionId, u3.id), eq(actionEvents.toStatus, "DENIED")));
    expect(denied).toHaveLength(1);
    expect(denied[0]?.data).toMatchObject({ decision: "DENY", matched_rules: ["no-undo"] });
    expect(await events(o3.id)).toBe(before);
    // The preview reads the undo rows as their own type, as the proposal did.
    const preview = await withOrg(pgx.app, t.org, (tx) =>
      readActionsForPreview(tx, { orgId: t.org, days: 7, limit: 100 }),
    );
    const subjects = preview.filter((a) => a.type === "cms.unpublish_post").map((a) => a.subject);
    expect(subjects).toHaveLength(3);
    for (const x of subjects) expect(x).toMatchObject({ action_type: "cms.unpublish_post" });
    // A denied undo is not live: under a later policy a new key proposes again.
    await policy([]);
    expect((await undo(t, agent(t), input(o3, "p4"))).created).toBe(true);
  });

  it("race: a policy published between the read and the insert is retried once, then policy_changed; one key at once is one undo", async () => {
    const t = await fx.undoTenant("PuRace");
    let n = 0;
    const publish = () =>
      withOrg(pgx.app, t.org, (tx) =>
        insertPolicyVersion(tx, {
          orgId: t.org,
          document: { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] },
          documentHash: hex(`policy:PuRace:${++n}`),
          createdByUserId: t.user,
        }),
      );
    const [o, o2, o3] = [await published(t), await published(t), await published(t)];
    await publish();
    // Publishes on another connection when the proposal asks for the database clock, which it
    // does after reading the policy and before the insert: the insert then names a stale version.
    let publishes = 0;
    const racing =
      (times: number) =>
      (db: Db): Db =>
        new Proxy(db, {
          get(target, prop, receiver) {
            if (prop === "transaction")
              return (fn: (inner: Db) => Promise<unknown>, ...rest: unknown[]) =>
                (target.transaction as (...a: unknown[]) => Promise<unknown>)(
                  (inner: Db) => fn(racing(times)(inner)),
                  ...rest,
                );
            if (prop === "execute")
              return async (...args: unknown[]) => {
                if (publishes < times && sqlText(args[0]).includes("clock_timestamp")) {
                  publishes++;
                  await publish();
                }
                return (target.execute as (...a: unknown[]) => Promise<unknown>)(...args);
              };
            const v: unknown = Reflect.get(target, prop, receiver);
            return typeof v === "function" ? (v.bind(target) as unknown) : v;
          },
        });
    const run = (k: string, times: number) =>
      withOrg(pgx.app, t.org, (tx) => proposeUndo(racing(times)(tx), agent(t), input(o, k), NOW));
    const lost = await run("r1", 99).catch((e: unknown) => e);
    expect(publishes).toBe(2);
    expect((lost as { code?: string }).code).toBe("policy_changed");
    expect(
      (await pgx.admin.select().from(actions).where(eq(actions.undoesActionId, o.id))).length,
    ).toBe(0);
    publishes = 0;
    const won = await run("r2", 1);
    expect(publishes).toBe(1);
    expect((await fx.read(won.actionId)).policyVersion).toBe(n);
    // A second original: the same key four times at once is one undo; four keys are one undo.
    const same = await Promise.all(
      Array.from({ length: 4 }, () => undo(t, agent(t), input(o2, "same"))),
    );
    expect(new Set(same.map((x) => x.actionId)).size).toBe(1);
    expect(same.filter((x) => x.created)).toHaveLength(1);
    const keys = await Promise.all(
      ["k1", "k2", "k3", "k4"].map((k) => refused(undo(t, agent(t), input(o3, k)))),
    );
    expect(keys.filter(([c]) => c === "proposed")).toHaveLength(1);
    expect(keys.filter(([c]) => c === "undo_exists")).toHaveLength(3);
  });

  it("race: the same key committed between the replay and the live-undo check answers the winner, never undo_exists", async () => {
    const t = await fx.undoTenant("PuSame");
    const o = await published(t);
    let won: Awaited<ReturnType<typeof undo>> | undefined;
    // Holds the second `select` of the proposal (the original's read, after the replay found
    // nothing) until the same key's winner has committed on another connection.
    const commitWinner = async () => {
      won ??= await undo(t, agent(t), input(o, "same-key"));
    };
    const gate = <T extends object>(b: T): T =>
      new Proxy(b, {
        get(target, prop, receiver) {
          const v: unknown = Reflect.get(target, prop, receiver);
          if (prop === "then")
            return (res: (x: unknown) => unknown, rej: (e: unknown) => unknown) =>
              commitWinner().then(
                () => (target as unknown as PromiseLike<unknown>).then(res, rej),
                rej,
              );
          if (typeof v !== "function") return v;
          return (...a: unknown[]) => {
            const out: unknown = (v as (...x: unknown[]) => unknown).apply(target, a);
            return out === target
              ? (receiver as unknown)
              : typeof out === "object" && out !== null
                ? gate(out)
                : out;
          };
        },
      });
    const hooked = (db: Db): Db => {
      let selects = 0;
      return new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "select")
            return (...a: unknown[]) => {
              const b = (target.select as (...x: unknown[]) => object)(...a);
              return ++selects === 2 ? gate(b) : b;
            };
          const v: unknown = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? (v.bind(target) as unknown) : v;
        },
      });
    };
    const late = await withOrg(pgx.app, t.org, (tx) =>
      proposeUndo(hooked(tx), agent(t), input(o, "same-key"), NOW),
    );
    expect(won?.created).toBe(true);
    expect(late).toEqual({ ...won, created: false });
    expect(
      (await pgx.admin.select().from(actions).where(eq(actions.undoesActionId, o.id))).length,
    ).toBe(1);
  });
});

// REAL POSTGRES: migration 0031 (LEV-012 slice S2; ADR-008 §2.1–§2.4, §5 items 1–7;
// docs/lev-012/spec.md §4.2). Two tenants without a parent (A, B), two sites, plus an agency with
// one client.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  approvals,
  createApiKey,
  insertPolicyVersion,
  latestPolicyVersion,
  policies,
  users,
  withOrg,
} from "../src/index.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  failure,
  hex,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres } from "./pg.js";

const DOC = { schema: "levyrail.policy.v1", default: "REQUIRE_APPROVAL", rules: [] };
const PEPPER = "p".repeat(32);

describePg("policies and the policy decision of an action (0031, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B" | "C", Tenant>;
  let agency: string;
  let agencyUser: string;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 40, org));
    }
    agency = await createOrg(pgx.admin, "Agency", "platform");
    const client = await createOrg(pgx.admin, "C", "seller", agency);
    ten.C = await withOrg(app, client, (tx) => tenant(tx, "C", 4, client));
    const [u] = await pgx.admin
      .insert(users)
      .values({ orgId: agency, displayName: "Agency approver" })
      .returning({ id: users.id });
    agencyUser = u?.id ?? "";
  });
  afterAll(async () => {
    await pgx.close();
  });

  type K = "A" | "B" | "C";
  const policy = (k: K, over: Partial<Parameters<typeof insertPolicyVersion>[1]> = {}, db = app) =>
    withOrg(db, ten[k].org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: ten[k].org,
        document: DOC,
        documentHash: hex(`doc-${String(++n)}`),
        createdByUserId: ten[k].user,
        ...over,
      }),
    );
  /**
   * A cms_post action of tenant `k` with the given policy columns (omitted: the defaults), plus
   * whatever `first` writes in the SAME transaction. An ALLOW or DENY action must be settled
   * there; by default `first` is the policy's own event.
   */
  const actionWith = async (
    k: K,
    p?: { version: number | null; decision: string },
    first?: (tx: Db, a: { id: string; snapshotHash: string }) => Promise<unknown>,
  ) => {
    const key = `p${String(++n)}`;
    return withOrg(app, ten[k].org, async (tx) => {
      const w = await workflow(tx, ten[k], key);
      if (p === undefined) return action(tx, ten[k], w, key);
      const [row] = await tx
        .insert(actions)
        .values({
          orgId: ten[k].org,
          workflowId: w.id,
          type: "cms.publish_post",
          agentId: ten[k].agent,
          idempotencyKey: key,
          fingerprint: hex(key),
          siteId: ten[k].site,
          postId: w.postId,
          draftVersion: "2027-03-04T09:00:00",
          sourceDraftDigest: hex("draft"),
          snapshotSchema: "levyrail.cms_publish.v1",
          snapshotHash: hex(`body-${key}`),
          expiresAt: new Date(T0.getTime() + 3_600_000),
          policyVersion: p.version,
          policyDecision: p.decision,
        })
        .returning();
      if (row === undefined) throw new Error("no action");
      const settle =
        first ??
        (p.decision === "ALLOW"
          ? (t: Db) => t.insert(actionEvents).values(policyEvent(k, row.id, "AUTHORIZED"))
          : p.decision === "DENY"
            ? (t: Db) => t.insert(actionEvents).values(policyEvent(k, row.id, "DENIED"))
            : undefined);
      await settle?.(tx, row);
      return row;
    });
  };
  const policyEvent = (k: K, id: string, to: string, over: object = {}, from = "PENDING") => ({
    orgId: ten[k].org,
    actionId: id,
    axis: "authorization",
    fromStatus: from,
    toStatus: to,
    actorKind: "system",
    source: "policy",
    occurredAt: T0,
    ...over,
  });
  /** The org's current version (publishing one when it has none). */
  const current = async (k: K) =>
    (await withOrg(app, ten[k].org, (tx) => latestPolicyVersion(tx, ten[k].org)))?.version ??
    (await policy(k)).version;
  const event = (k: K, id: string, to: string, over: object = {}, from = "PENDING") =>
    withOrg(app, ten[k].org, (tx) =>
      tx.insert(actionEvents).values(policyEvent(k, id, to, over, from)),
    );
  const approve = (k: K, a: { id: string; snapshotHash: string }, decision = "approve") =>
    withOrg(app, ten[k].org, (tx) =>
      tx.insert(approvals).values({
        orgId: ten[k].org,
        actionId: a.id,
        decision,
        approverUserId: ten[k].user,
        snapshotHash: a.snapshotHash,
        decidedAt: T0,
      }),
    );
  const status = async (id: string) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, id));
    return a;
  };

  it("versions: 1, 2, … per org, assigned by the database; a supplied version is ignored", async () => {
    const p1 = await policy("A");
    const p2 = await policy("A");
    expect([p1.version, p2.version]).toEqual([1, 2]);
    const forced = await withOrg(app, ten.A.org, async (tx) => {
      const [row] = await tx
        .insert(policies)
        .values({
          orgId: ten.A.org,
          version: 99,
          document: DOC,
          documentHash: hex("forced"),
          createdByUserId: ten.A.user,
          createdAt: new Date("2001-01-01T00:00:00Z"),
        })
        .returning();
      return row;
    });
    expect(forced?.version).toBe(3);
    expect(forced?.createdAt.getFullYear()).toBeGreaterThan(2001);
    expect((await policy("B")).version).toBe(1);
    expect(
      (await withOrg(app, ten.A.org, (tx) => latestPolicyVersion(tx, ten.A.org)))?.version,
    ).toBe(3);
  });

  it("twenty concurrent versions for one org get twenty distinct consecutive numbers", async () => {
    const before =
      (await withOrg(app, ten.B.org, (tx) => latestPolicyVersion(tx, ten.B.org)))?.version ?? 0;
    const made = await Promise.all(Array.from({ length: 20 }, () => policy("B")));
    expect(made.map((p) => p.version).sort((x, y) => x - y)).toEqual(
      Array.from({ length: 20 }, (_, i) => before + 1 + i),
    );
  });

  it("a policy row is a document object with a hash, and it never changes", async () => {
    const p = await policy("A");
    await expectDbError(policy("A", { document: [] as never }), /policies_document_object/);
    await expectDbError(policy("A", { documentHash: "abc" }), /policies_document_hash_sha256/);
    await expectDbError(
      policy("A", { document: { blob: "x".repeat(400_000), salt: Math.random() } }),
      /policies_document_size/,
    );
    for (const db of [pgx.admin, app]) {
      const run = (q: ReturnType<typeof sql>) =>
        db === app ? withOrg(app, ten.A.org, (tx) => tx.execute(q)) : db.execute(q);
      const pattern = db === app ? /permission denied|append-only/ : /append-only/;
      await expectDbError(run(sql`update policies set version = 1 where id = ${p.id}`), pattern);
      await expectDbError(
        run(sql`update policies set document = '{}'::jsonb where id = ${p.id}`),
        pattern,
      );
      await expectDbError(run(sql`delete from policies where id = ${p.id}`), pattern);
    }
    await expectDbError(pgx.admin.execute(sql`truncate policies cascade`), /append-only/);
  });

  it("tenant: A neither reads nor writes B's policy; no tenant context writes nothing", async () => {
    await policy("B");
    const seen = await withOrg(app, ten.A.org, (tx) => tx.select().from(policies));
    expect(new Set(seen.map((p) => p.orgId))).toEqual(new Set([ten.A.org]));
    expect(await app.select().from(policies)).toEqual([]);
    // A writing a policy for B, with its own or B's user: the row-level-security error, nothing else.
    for (const user of [ten.A.user, ten.B.user]) {
      await expectDbError(
        withOrg(app, ten.A.org, (tx) =>
          insertPolicyVersion(tx, {
            orgId: ten.B.org,
            document: DOC,
            documentHash: hex("x"),
            createdByUserId: user,
          }),
        ),
        /row-level security policy for table "policies"/,
      );
    }
    await expectDbError(
      insertPolicyVersion(app, {
        orgId: ten.A.org,
        document: DOC,
        documentHash: hex("x"),
        createdByUserId: ten.A.user,
      }),
      /row-level security policy for table "policies"/,
    );
    // A's own policy authored by B's user, or by nobody that exists.
    await expectDbError(policy("A", { createdByUserId: ten.B.user }), /created_by_user_id/);
    await expectDbError(
      policy("A", { createdByUserId: "00000000-0000-7000-8000-000000000000" }),
      /created_by_user_id/,
    );
  });

  it("agency: reads its client's policy, cannot write one, and its user cannot author one", async () => {
    const p = await policy("C");
    const seen = await withOrg(app, agency, (tx) => tx.select().from(policies));
    expect(seen.map((x) => x.id)).toEqual([p.id]);
    await expectDbError(
      withOrg(app, agency, (tx) =>
        insertPolicyVersion(tx, {
          orgId: ten.C.org,
          document: DOC,
          documentHash: hex("x"),
          createdByUserId: ten.C.user,
        }),
      ),
      /row-level security policy for table "policies"/,
    );
    // The client itself naming an agency user as author: refused (strict, unlike approvals).
    await expectDbError(policy("C", { createdByUserId: agencyUser }), /created_by_user_id/);
    // The client does not see up into the agency.
    await pgx.admin.insert(policies).values({
      orgId: agency,
      document: DOC,
      documentHash: hex("agency"),
      createdByUserId: agencyUser,
    });
    const byClient = await withOrg(app, ten.C.org, (tx) => tx.select().from(policies));
    expect(new Set(byClient.map((x) => x.orgId))).toEqual(new Set([ten.C.org]));
  });

  it("action columns: no policy means null and REQUIRE_APPROVAL; ALLOW or DENY needs a version", async () => {
    // Tenant C has no policy in this test: the defaults are the only valid pair.
    const fresh = await createOrg(pgx.admin, "Fresh");
    ten.C = await withOrg(app, fresh, (tx) => tenant(tx, "C2", 6, fresh));
    const plain = await actionWith("C");
    expect([plain.policyVersion, plain.policyDecision]).toEqual([null, "REQUIRE_APPROVAL"]);
    for (const decision of ["ALLOW", "DENY"])
      await expectDbError(
        actionWith("C", { version: null, decision }),
        /actions_policy_decision_needs_version/,
      );
    await expectDbError(
      actionWith("A", { version: await current("A"), decision: "MAYBE" }),
      /actions_policy_decision_known/,
    );
    const v = await current("A");
    const allowed = await actionWith("A", { version: v, decision: "ALLOW" });
    expect([allowed.policyVersion, allowed.policyDecision]).toEqual([v, "ALLOW"]);
    expect(
      (await actionWith("A", { version: v, decision: "REQUIRE_APPROVAL" })).policyVersion,
    ).toBe(v);
  });

  it("a new action names the org's CURRENT version: not a stale one, not another org's, not none", async () => {
    await policy("A");
    const v = (await policy("A")).version;
    for (const stale of [v - 1, 1, v + 1, 9999])
      await expectDbError(
        actionWith("A", { version: stale, decision: "ALLOW" }),
        /not the current policy version/,
      );
    // "No policy" cannot be claimed once the org has one.
    await expectDbError(actionWith("A"), /not the current policy version/);
    await expectDbError(
      actionWith("A", { version: null, decision: "REQUIRE_APPROVAL" }),
      /not the current policy version/,
    );
    // B's current number is not C's: C (no policy) cannot borrow it.
    const vb = await current("B");
    await expectDbError(
      actionWith("C", { version: vb, decision: "ALLOW" }),
      /not the current policy version/,
    );
    expect((await actionWith("A", { version: v, decision: "ALLOW" })).policyVersion).toBe(v);
    // A publish makes the next proposal use the new version; the old action keeps its own.
    const old = await actionWith("A", { version: v, decision: "REQUIRE_APPROVAL" });
    const next = (await policy("A")).version;
    await expectDbError(
      actionWith("A", { version: v, decision: "ALLOW" }),
      /not the current policy version/,
    );
    expect((await actionWith("A", { version: next, decision: "ALLOW" })).policyVersion).toBe(next);
    expect((await status(old.id))?.policyVersion).toBe(v);
  });

  it("an action for an org the session cannot see gets the row-level-security error, whatever its policy", async () => {
    const vb = await current("B");
    for (const version of [vb, null, 9999]) {
      const result = await failure(
        withOrg(app, ten.A.org, (tx) =>
          tx.insert(actions).values({
            orgId: ten.B.org,
            workflowId: null,
            type: "custom.probe",
            targetKind: "generic",
            executionMode: "delegated",
            agentId: ten.A.agent,
            idempotencyKey: `probe-${String(++n)}`,
            fingerprint: hex("probe"),
            snapshotSchema: "levyrail.action.v1",
            snapshotHash: hex("probe"),
            expiresAt: new Date(T0.getTime() + 3_600_000),
            policyVersion: version,
            policyDecision: "REQUIRE_APPROVAL",
          }),
        ),
      );
      expect(result).toMatch(
        /row-level security policy for table "actions"|cross-tenant reference/,
      );
      expect(result).not.toMatch(/current policy version/);
    }
  });

  it("the policy columns of an action never change, for the tenant and for the owner with the flag", async () => {
    const v = await current("A");
    const a = await actionWith("A", { version: v, decision: "REQUIRE_APPROVAL" });
    const attempts = [
      sql`update actions set policy_decision = 'ALLOW' where id = ${a.id}`,
      sql`update actions set policy_version = null where id = ${a.id}`,
      sql`update actions set policy_decision = 'DENY' where id = ${a.id}`,
    ];
    for (const q of attempts) {
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => tx.execute(q)),
        /permission denied|state changes only through action_events/,
      );
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`select set_config('levyrail.action_apply', ${a.id}, true)`);
          await tx.execute(q);
        }),
        /state changes only through action_events/,
      );
    }
  });

  it("ALLOW: authorized by the policy in the transaction that creates it, with no approval", async () => {
    const v = await current("A");
    const a = await actionWith("A", { version: v, decision: "ALLOW" });
    expect((await status(a.id))?.authorizationStatus).toBe("AUTHORIZED");
    expect(await pgx.admin.select().from(approvals).where(eq(approvals.actionId, a.id))).toEqual(
      [],
    );
    // Left PENDING at commit: refused (it would wait for an approval that cannot come).
    await expectDbError(
      actionWith("A", { version: v, decision: "ALLOW" }, () => Promise.resolve()),
      /not settled in the transaction that created it/,
    );
    const p = { version: v, decision: "ALLOW" };
    const ev =
      (to: string, over: object = {}) =>
      (tx: Db, row: { id: string }) =>
        tx.insert(actionEvents).values(policyEvent("A", row.id, to, over));
    // Not by a person or an agent, not by another source, and never another ending.
    for (const first of [
      ev("AUTHORIZED", { actorKind: "user", actorId: ten.A.user }),
      ev("AUTHORIZED", { actorKind: "agent", actorId: ten.A.agent }),
      ev("DENIED"),
      ev("REJECTED", { source: "api" }),
      ev("CANCELLED", { source: "api" }),
      ev("EXPIRED", { source: "expiry" }),
    ])
      expect(await failure(actionWith("A", p, first))).toMatch(/without its evidence/);
    expect(await failure(actionWith("A", p, ev("AUTHORIZED", { source: "api" })))).toMatch(
      /AUTHORIZED without an approve decision/,
    );
    // An approval row for it is refused, before and after it is authorized.
    for (const decision of ["approve", "reject"])
      expect(
        await failure(
          actionWith("A", p, (tx, row) =>
            tx.insert(approvals).values({
              orgId: ten.A.org,
              actionId: row.id,
              decision,
              approverUserId: ten.A.user,
              snapshotHash: row.snapshotHash,
              decidedAt: T0,
            }),
          ),
        ),
      ).toMatch(/the policy decided ALLOW/);
    await expectDbError(approve("A", a), /is AUTHORIZED, not PENDING/);
  });

  it("DENY: denied by the policy in the transaction that creates it; that is the end", async () => {
    const v = await current("B");
    const p = { version: v, decision: "DENY" };
    const a = await actionWith("B", p);
    const s = await status(a.id);
    expect([s?.authorizationStatus, s?.executionStatus]).toEqual(["DENIED", "NOT_STARTED"]);
    expect(s?.closedAt).not.toBeNull();
    await expectDbError(
      actionWith("B", p, () => Promise.resolve()),
      /not settled in the transaction that created it/,
    );
    const ev =
      (to: string, over: object = {}) =>
      (tx: Db, row: { id: string }) =>
        tx.insert(actionEvents).values(policyEvent("B", row.id, to, over));
    for (const first of [
      ev("AUTHORIZED"),
      ev("DENIED", { source: "api" }),
      ev("DENIED", { actorKind: "user", actorId: ten.B.user }),
      ev("REJECTED", { source: "api" }),
      ev("CANCELLED", { source: "api" }),
      ev("EXPIRED", { source: "expiry" }),
    ])
      // Refused at commit by the event's evidence rule or by the "settled" rule, whichever
      // fires first: both mean the same thing here.
      expect(await failure(actionWith("B", p, first))).toMatch(
        /without its evidence|not settled in the transaction that created it/,
      );
    expect(
      await failure(
        actionWith("B", p, (tx, row) =>
          tx.insert(approvals).values({
            orgId: ten.B.org,
            actionId: row.id,
            decision: "approve",
            approverUserId: ten.B.user,
            snapshotHash: row.snapshotHash,
            decidedAt: T0,
          }),
        ),
      ),
    ).toMatch(/the policy decided DENY/);
    for (const to of ["AUTHORIZED", "PENDING", "CANCELLED", "EXPIRED"])
      expect(await failure(event("B", a.id, to, {}, "DENIED"))).toMatch(/is not allowed|closed/);
  });

  it("defence in depth: an approve row that got past check_approval still does not authorize an ALLOW or DENY action", async () => {
    const v = await current("A");
    for (const decision of ["ALLOW", "DENY"]) {
      const a = await actionWith("A", { version: v, decision: "REQUIRE_APPROVAL" });
      // The owner, with triggers off, turns the pending action into a decided one and plants an
      // approval; the event then goes through every trigger again.
      const outcome = await failure(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`set local session_replication_role = replica`);
          await tx.execute(
            sql`update actions set policy_decision = ${decision} where id = ${a.id}`,
          );
          await tx.insert(approvals).values({
            orgId: ten.A.org,
            actionId: a.id,
            decision: "approve",
            approverUserId: ten.A.user,
            snapshotHash: a.snapshotHash,
            decidedAt: T0,
          });
          await tx.execute(sql`set local session_replication_role = origin`);
          await tx.insert(actionEvents).values(
            policyEvent("A", a.id, "AUTHORIZED", {
              actorKind: "user",
              actorId: ten.A.user,
              source: "api",
            }),
          );
        }),
      );
      expect(outcome).toMatch(/without its evidence/);
      expect((await status(a.id))?.authorizationStatus).toBe("PENDING");
    }
  });

  it("REQUIRE_APPROVAL: the approval path is as before; the policy cannot authorize or deny it", async () => {
    const v = await current("A");
    const a = await actionWith("A", { version: v, decision: "REQUIRE_APPROVAL" });
    expect((await status(a.id))?.authorizationStatus).toBe("PENDING");
    expect(await failure(event("A", a.id, "AUTHORIZED"))).toMatch(/without its evidence/);
    expect(await failure(event("A", a.id, "DENIED"))).toMatch(/without its evidence/);
    expect(await failure(event("A", a.id, "AUTHORIZED", { source: "api" }))).toMatch(
      /AUTHORIZED without an approve decision/,
    );
    // An approval together with a policy-sourced event is still not the policy's decision.
    expect(
      await failure(
        withOrg(app, ten.A.org, async (tx) => {
          await tx.insert(approvals).values({
            orgId: ten.A.org,
            actionId: a.id,
            decision: "approve",
            approverUserId: ten.A.user,
            snapshotHash: a.snapshotHash,
            decidedAt: T0,
          });
          await tx.insert(actionEvents).values(policyEvent("A", a.id, "AUTHORIZED"));
        }),
      ),
    ).toMatch(/without its evidence/);
    await withOrg(app, ten.A.org, (tx) => authorize(tx, ten.A, a));
    expect((await status(a.id))?.authorizationStatus).toBe("AUTHORIZED");
    // It may still be rejected or cancelled by its own paths.
    const b = await actionWith("A", { version: v, decision: "REQUIRE_APPROVAL" });
    await event("A", b.id, "CANCELLED", {
      source: "api",
      actorKind: "agent",
      actorId: ten.A.agent,
    });
    expect((await status(b.id))?.authorizationStatus).toBe("CANCELLED");
  });

  it("tenant: B cannot move A's action through the policy path", async () => {
    const a = await actionWith("A", { version: await current("A"), decision: "REQUIRE_APPROVAL" });
    for (const to of ["AUTHORIZED", "DENIED"])
      expect(
        await failure(
          withOrg(app, ten.B.org, (tx) =>
            tx.insert(actionEvents).values({ ...policyEvent("A", a.id, to), orgId: ten.B.org }),
          ),
        ),
      ).toMatch(/cross-tenant reference|row-level security/);
    expect((await status(a.id))?.authorizationStatus).toBe("PENDING");
  });

  it("no tenant can hold the lock that orders another org's publishes", async () => {
    // The counter row is unreachable for the runtime role, and so is every advisory key a tenant
    // could guess: B publishes while A holds whatever it can take.
    await policy("B");
    const release = await new Promise<() => void>((resolve, reject) => {
      withOrg(app, ten.A.org, async (tx) => {
        for (const q of [
          sql`select * from policy_heads for update`,
          sql`update policy_heads set version = 1`,
          sql`insert into policy_heads (org_id, version) values (${ten.A.org}, 1)`,
        ]) {
          const r = await failure(tx.transaction((sp) => sp.execute(q)));
          if (!/permission denied/.test(r)) throw new Error(`policy_heads reachable: ${r}`);
        }
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`levyrail.policy:${ten.B.org}`}, 0))`,
        );
        await new Promise<void>((done) => resolve(done));
      }).catch(reject);
    });
    try {
      const before = await current("B");
      expect((await policy("B")).version).toBe(before + 1);
    } finally {
      release();
    }
  });

  it("scopes policies:write and kill_switch:write belong to a person", async () => {
    for (const scope of ["policies:write", "kill_switch:write"] as const) {
      await expectDbError(
        withOrg(app, ten.A.org, (tx) => createApiKey(tx, ten.A.org, [scope], { pepper: PEPPER })),
        /api_keys_decide_needs_user/,
      );
      await expectDbError(
        withOrg(app, ten.A.org, (tx) =>
          createApiKey(tx, ten.A.org, ["actions:write", scope], {
            pepper: PEPPER,
            agentId: ten.A.agent,
          }),
        ),
        /api_keys_decide_needs_user/,
      );
      const key = await withOrg(app, ten.A.org, (tx) =>
        createApiKey(tx, ten.A.org, [scope, "approvals:decide"], {
          pepper: PEPPER,
          userId: ten.A.user,
        }),
      );
      expect(key.prefix).toMatch(/^lr_test_/);
    }
    await expectDbError(
      pgx.admin.execute(sql`
        insert into api_keys (id, org_id, prefix, secret_hash, scopes)
        values (gen_random_uuid(), ${ten.A.org}, 'lr_test_pol00031', ${hex("k")}, array['policies:admin'])`),
      /api_keys_scopes_known/,
    );
  });
});

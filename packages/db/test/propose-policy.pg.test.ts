// REAL POSTGRES: LEV-012 A6.2 (docs/lev-012/spec-policy-wiring.md §5; ADR-008 §2.2, §2.4,
// §5 tests 1–3, 5–7): the policy decision in the propose transaction. Tenants A and B, two
// sites for A, an agency P with its client C.
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  ActionError,
  type Db,
  actionEvents,
  actions,
  approvals,
  beginDispatch,
  claimJobs,
  cmsDrafts,
  cmsSites,
  decideApproval,
  insertPolicyVersion,
  jobs,
  openWorkflow,
  policies,
  proposeAction,
  publishAttempts,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, hex, tenant } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

const cms: CmsReader = {
  readPost: (): Promise<CmsPost> =>
    Promise.resolve({
      postId: "",
      status: "draft",
      version: "v1",
      title: "",
      content: "",
      link: "",
    }),
};
type K = "A" | "B" | "C" | "P";
type Rule = { id: string; effect: string; when?: Record<string, unknown> };
const doc = (rules: Rule[], dflt = "REQUIRE_APPROVAL") => ({
  schema: "levyrail.policy.v1",
  default: dflt,
  rules,
});
const ALLOW_CMS: Rule = { id: "allow-cms", effect: "ALLOW", when: { action_type: ["cms.*"] } };
const DENY_ALL: Rule = { id: "deny-all", effect: "DENY" };
const ALL_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

describePg("the policy decision at propose (A6.2, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  let siteA2: string;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 40, org));
    }
    const agency = await createOrg(pgx.admin, "P", "platform");
    ten.P = await withOrg(app, agency, (tx) => tenant(tx, "P", 6, agency));
    const client = await createOrg(pgx.admin, "C", "seller", agency);
    ten.C = await withOrg(app, client, (tx) => tenant(tx, "C", 6, client));
    siteA2 = await withOrg(app, ten.A.org, async (tx) => {
      const [s] = await tx
        .insert(cmsSites)
        .values({
          orgId: ten.A.org,
          kind: "wordpress",
          baseUrl: "https://Second.Example:8443/blog",
          credentialRef: "WP_DEMO",
        })
        .returning();
      for (let i = 0; i < 6; i++)
        await tx
          .insert(cmsDrafts)
          .values({ orgId: ten.A.org, siteId: s?.id ?? "", postId: String(900 + i) });
      return s?.id ?? "";
    });
  });
  afterAll(async () => {
    await pgx.close();
  });

  const publish = (k: K, rules: Rule[], dflt?: string, db: Db = app) =>
    withOrg(db, ten[k].org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: ten[k].org,
        document: doc(rules, dflt),
        documentHash: hex(`doc-${String(++n)}`),
        createdByUserId: ten[k].user,
      }),
    );
  /** A new workflow and a proposal on it; `wrap` may stand between the code and its transaction. */
  const propose = (
    k: K,
    key = `k-${String(++n)}`,
    o: { site?: string; now?: Date; wrap?: (tx: Db) => Db; session?: string[] } = {},
  ) =>
    withOrg(app, ten[k].org, async (tx) => {
      for (const q of o.session ?? []) await tx.execute(sql.raw(q));
      const p = { orgId: ten[k].org, agentId: ten[k].agent };
      const w = await openWorkflow(
        tx,
        p,
        { idempotencyKey: `w-${key}`, siteId: o.site ?? ten[k].site },
        T0,
      );
      return proposeAction(
        (o.wrap ?? ((x) => x))(tx),
        cms,
        p,
        {
          idempotencyKey: key,
          workflowId: w.workflowId,
          title: "t",
          content: key,
          expiresAt: new Date((o.now ?? T0).getTime() + 3_600_000),
        },
        o.now ?? T0,
      );
    });
  const state = async (id: string) => {
    const [a] = await pgx.admin.select().from(actions).where(eq(actions.id, id));
    const ev = await pgx.admin
      .select()
      .from(actionEvents)
      .where(eq(actionEvents.actionId, id))
      .orderBy(actionEvents.seq);
    const js = await pgx.admin.select().from(jobs).where(eq(jobs.actionId, id));
    const ap = await pgx.admin.select().from(approvals).where(eq(approvals.actionId, id));
    if (a === undefined) throw new Error("no action");
    return { a, ev, js, ap };
  };
  const approve = (k: K, id: string, snapshotHash: string) =>
    withOrg(app, ten[k].org, (tx) =>
      decideApproval(
        tx,
        { orgId: ten[k].org, userId: ten[k].user },
        id,
        { decision: "approve", snapshotHash },
        T0,
      ),
    );

  it("1. no policy: REQUIRE_APPROVAL, no version, no event, nothing queued", async () => {
    const r = await propose("B");
    expect(r).toMatchObject({ created: true, decision: "REQUIRE_APPROVAL" });
    const s = await state(r.actionId);
    expect([s.a.policyVersion, s.a.policyDecision, s.a.authorizationStatus]).toEqual([
      null,
      "REQUIRE_APPROVAL",
      "PENDING",
    ]);
    expect([s.ev.length, s.js.length]).toEqual([0, 0]);
    await expect(approve("B", r.actionId, r.snapshotHash)).resolves.toBe("approved");
  });

  it("2b. dispatch still needs an approval when the policy did not allow", async () => {
    // Forged by the owner with triggers off (no honest path leads here): a REQUIRE_APPROVAL
    // action that is AUTHORIZED and QUEUED with a dispatch job but no approval row. The last
    // check before the CMS call must stop it, whatever put it in the queue.
    const r = await propose("B", "forged");
    expect(r.decision).toBe("REQUIRE_APPROVAL");
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update actions set authorization_status = 'AUTHORIZED', execution_status = 'QUEUED' where id = ${r.actionId}::uuid`,
      );
      await tx
        .insert(jobs)
        .values({ orgId: ten.B.org, kind: "dispatch", actionId: r.actionId, runAfter: T0 });
    });
    const job = (await claimJobs(app, new Date(T0.getTime() + 1000), 60, 50)).find(
      (j) => j.actionId === r.actionId,
    );
    if (job === undefined) throw new Error("the forged job was not claimed");
    const stopped = await withOrg(app, ten.B.org, (tx) =>
      beginDispatch(tx, cms, job, new Date(T0.getTime() + 1000)),
    );
    expect(stopped).toEqual({ outcome: "stopped", reason: "approval or snapshot missing" });
    expect(
      await pgx.admin
        .select()
        .from(publishAttempts)
        .where(eq(publishAttempts.actionId, r.actionId)),
    ).toHaveLength(0);
    expect((await state(r.actionId)).a.authorizationStatus).toBe("INVALIDATED");
  });

  it("7. tenant: only the org's own policy decides (B, the agency and its client)", async () => {
    // B allows every cms action; A, P and C have no policy yet.
    await publish("B", [ALLOW_CMS]);
    expect((await propose("B")).decision).toBe("ALLOW");
    for (const k of ["A", "P", "C"] as const)
      expect((await propose(k)).decision).toBe("REQUIRE_APPROVAL");
    // The agency denies everything: its client is not denied; then the reverse.
    await publish("P", [DENY_ALL]);
    expect((await propose("P")).decision).toBe("DENY");
    expect((await propose("C")).decision).toBe("REQUIRE_APPROVAL");
    await publish("C", [ALLOW_CMS]);
    expect((await propose("C")).decision).toBe("ALLOW");
    expect((await propose("P")).decision).toBe("DENY");
    expect((await propose("A")).decision).toBe("REQUIRE_APPROVAL");
    const r = await propose("C");
    expect((await state(r.actionId)).a.policyVersion).toBe(1);
  });

  it("2, 4. ALLOW: authorized and queued by the policy, no approval, event data, a claimable job", async () => {
    await publish("A", [
      ALLOW_CMS,
      { id: "allow-too", effect: "ALLOW", when: { action_type: ["cms.publish_post"] } },
      { id: "other", effect: "DENY", when: { action_type: ["mail.*"] } },
    ]);
    const r = await propose("A");
    expect(r).toMatchObject({ created: true, decision: "ALLOW" });
    const s = await state(r.actionId);
    expect([s.a.policyVersion, s.a.policyDecision]).toEqual([1, "ALLOW"]);
    expect([s.a.authorizationStatus, s.a.executionStatus, s.a.closedAt]).toEqual([
      "AUTHORIZED",
      "QUEUED",
      null,
    ]);
    expect(
      s.ev.map((e) => [e.axis, e.fromStatus, e.toStatus, e.actorKind, e.actorId, e.source]),
    ).toEqual([
      ["authorization", "PENDING", "AUTHORIZED", "system", null, "policy"],
      ["execution", "NOT_STARTED", "QUEUED", "system", null, "policy"],
    ]);
    expect(s.ev[0]?.data).toEqual({
      policy_version: 1,
      decision: "ALLOW",
      matched_rules: ["allow-cms", "allow-too"],
      reason: "rule",
    });
    expect(s.ap).toHaveLength(0);
    expect(s.js.map((j) => [j.kind, j.status])).toEqual([["dispatch", "queued"]]);
    // Event and job times are the caller's `now`, as for an approval; only the policy window
    // is read on the database clock.
    expect([...s.ev.map((e) => e.occurredAt.getTime()), s.js[0]?.runAfter.getTime()]).toEqual([
      T0.getTime(),
      T0.getTime(),
      T0.getTime(),
    ]);
    await expect(approve("A", r.actionId, r.snapshotHash)).rejects.toMatchObject({
      code: "not_pending",
    });
    // No person involved: the worker claims the job and the last check before the CMS call
    // accepts the recorded ALLOW (ADR-008 §2.4) — one attempt, on the action's snapshot.
    const claimed = await claimJobs(app, new Date(T0.getTime() + 1000), 60, 50);
    const job = claimed.find((j) => j.actionId === r.actionId);
    if (job === undefined) throw new Error("the dispatch job was not claimed");
    const go = await withOrg(app, ten.A.org, (tx) =>
      beginDispatch(tx, cms, job, new Date(T0.getTime() + 1000)),
    );
    expect(go.outcome).toBe("dispatch");
    const attempts = await pgx.admin
      .select()
      .from(publishAttempts)
      .where(eq(publishAttempts.actionId, r.actionId));
    expect(attempts.map((x) => x.snapshotHash)).toEqual([r.snapshotHash]);
    expect((await state(r.actionId)).a.executionStatus).toBe("DISPATCHING");
  });

  it("3, 5, 11. DENY is final and not an error; versions stay; a replay is never decided again", async () => {
    const allowed = await propose("A", "v1-action");
    await publish("A", [DENY_ALL], "DENY"); // v2
    const r = await propose("A", "denied");
    expect(r).toMatchObject({ created: true, decision: "DENY" });
    const s = await state(r.actionId);
    expect([
      s.a.policyVersion,
      s.a.policyDecision,
      s.a.authorizationStatus,
      s.a.executionStatus,
    ]).toEqual([2, "DENY", "DENIED", "NOT_STARTED"]);
    expect(s.a.closedAt).not.toBeNull();
    expect(s.ev.map((e) => [e.axis, e.toStatus, e.actorKind, e.source])).toEqual([
      ["authorization", "DENIED", "system", "policy"],
    ]);
    expect(s.ev[0]?.data).toEqual({
      policy_version: 2,
      decision: "DENY",
      matched_rules: ["deny-all"],
      reason: "rule",
    });
    expect([s.js.length, s.ap.length]).toEqual([0, 0]);
    await expect(approve("A", r.actionId, r.snapshotHash)).rejects.toMatchObject({
      code: "not_pending",
    });
    // The v1 action keeps version 1 on the row and its event; its replay answers ALLOW.
    const old = await state(allowed.actionId);
    expect([
      old.a.policyVersion,
      (old.ev[0]?.data as { policy_version: number }).policy_version,
    ]).toEqual([1, 1]);
    const before = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*)::text as n from actions`,
    );
    const again = await withOrg(app, ten.A.org, (tx) =>
      proposeAction(
        tx,
        cms,
        { orgId: ten.A.org, agentId: ten.A.agent },
        {
          idempotencyKey: "v1-action",
          workflowId: old.a.workflowId ?? "",
          title: "t",
          content: "v1-action",
          expiresAt: new Date(T0.getTime() + 3_600_000),
        },
        T0,
      ),
    );
    expect(again).toEqual({ ...allowed, created: false });
    // The denied action's replay answers DENY again; it is not decided again either.
    expect(await propose("A", "denied")).toEqual({ ...r, created: false });
    expect(await queryRows(pgx.admin, sql`select count(*)::text as n from actions`)).toEqual(
      before,
    );
    // A new key is decided anew, under the default this time (no rule left to match).
    await publish("A", [], "DENY"); // v3
    const third = await propose("A");
    expect(third.decision).toBe("DENY");
    expect((await state(third.actionId)).ev[0]?.data).toEqual({
      policy_version: 3,
      decision: "DENY",
      matched_rules: [],
      reason: "default",
    });
  });

  it("6. an unreadable active version denies: never ALLOW, never the older version", async () => {
    await publish("A", [ALLOW_CMS]); // v4 would allow
    await withOrg(pgx.admin, ten.A.org, (tx) =>
      tx.insert(policies).values({
        orgId: ten.A.org,
        document: { schema: "levyrail.policy.v9", anything: true },
        documentHash: hex("unreadable"),
        createdByUserId: ten.A.user,
      }),
    ); // v5
    const r = await propose("A");
    expect(r.decision).toBe("DENY");
    const s = await state(r.actionId);
    expect([s.a.policyVersion, s.a.authorizationStatus]).toEqual([5, "DENIED"]);
    expect(s.ev[0]?.data).toMatchObject({ decision: "DENY", reason: "policy_unreadable" });
  });

  it("8. target: the stored site's base URL is what host and URL-prefix rules see", async () => {
    await publish("A", [
      {
        id: "site-one",
        effect: "ALLOW",
        when: { action_type: ["cms.*"], target: { hosts: ["a.example"] } },
      },
    ]);
    expect((await propose("A")).decision).toBe("ALLOW");
    expect((await propose("A", undefined, { site: siteA2 })).decision).toBe("REQUIRE_APPROVAL");
    // The second site's stored URL has an upper-case host and a port: a host rule still sees it.
    await publish("A", [
      {
        id: "site-two",
        effect: "ALLOW",
        when: { action_type: ["cms.*"], target: { hosts: ["second.example"] } },
      },
    ]);
    expect((await propose("A", undefined, { site: siteA2 })).decision).toBe("ALLOW");
    expect((await propose("A")).decision).toBe("REQUIRE_APPROVAL");
    await publish("A", [
      ALLOW_CMS,
      {
        id: "no-blog",
        effect: "DENY",
        when: { target: { url_prefixes: ["https://second.example:8443/blog"] } },
      },
    ]);
    expect((await propose("A")).decision).toBe("ALLOW");
    expect((await propose("A", undefined, { site: siteA2 })).decision).toBe("DENY");
  });

  it("9. time: the window is read on the database clock, whatever now the caller passes", async () => {
    const [t] = await queryRows<{ h: number }>(
      pgx.admin,
      sql`select extract(hour from now() at time zone 'UTC')::int as h`,
    );
    const hh = (d: number) => `${String(((((t?.h ?? 0) + d) % 24) + 24) % 24).padStart(2, "0")}:00`;
    const windowRule = (from: string, to: string): Rule => ({
      id: "hours",
      effect: "ALLOW",
      when: { action_type: ["cms.*"], time_utc: { days: ALL_DAYS, from, to } },
    });
    // The database's hour is inside [h-1, h+2): allowed, although the caller's clock (T0 and
    // T0 + 12 h) cannot both be inside a three-hour window.
    await publish("A", [windowRule(hh(-1), hh(2))]);
    for (const now of [T0, new Date(T0.getTime() + 12 * 3_600_000)])
      expect((await propose("A", undefined, { now })).decision).toBe("ALLOW");
    // The clock is read as a number, so a session with another DateStyle and TimeZone decides
    // the same (issue #374; independent review).
    expect(
      (
        await propose("A", undefined, {
          session: ["set local datestyle = 'German, DMY'", "set local timezone = 'Asia/Tokyo'"],
        })
      ).decision,
    ).toBe("ALLOW");
    // Not the server's clock either: with this process twelve hours ahead, still the database's.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 12 * 3_600_000 });
    try {
      expect((await propose("A")).decision).toBe("ALLOW");
    } finally {
      vi.useRealTimers();
    }
    // The database's hour is outside [h+3, h+6): not allowed, for a caller clock inside it too.
    await publish("A", [windowRule(hh(3), hh(6))]);
    const inside = new Date();
    inside.setUTCHours(inside.getUTCHours() + 4);
    for (const now of [T0, inside])
      expect((await propose("A", undefined, { now })).decision).toBe("REQUIRE_APPROVAL");
  });

  it("10. race: a policy published between the read and the insert", async () => {
    await publish("B", [ALLOW_CMS]);
    // Publishes a new version for B on another connection each time the propose code, having
    // read the policy, asks the database for its clock: the insert then names a stale version.
    // (This relies on the clock read being the only raw `execute` between the policy read and
    // the insert; if that changes, the "always wins" half below goes red.)
    let publishes = 0;
    const racing =
      (times: number, rules: Rule[]) =>
      (db: Db): Db => {
        const wrap = (tx: Db): Db =>
          new Proxy(tx, {
            get(target, prop, receiver) {
              if (prop === "transaction")
                return (fn: (inner: Db) => Promise<unknown>, ...rest: unknown[]) =>
                  (target.transaction as (...a: unknown[]) => Promise<unknown>)(
                    (inner: Db) => fn(wrap(inner)),
                    ...rest,
                  );
              if (prop === "execute")
                return async (...args: unknown[]) => {
                  if (publishes < times) {
                    publishes++;
                    await publish("B", rules, undefined, pgx.admin);
                  }
                  return (target.execute as (...a: unknown[]) => Promise<unknown>)(...args);
                };
              const v: unknown = Reflect.get(target, prop, receiver);
              return typeof v === "function" ? (v.bind(target) as unknown) : v;
            },
          });
        return wrap(db);
      };
    const head = async () =>
      (
        await queryRows<{ v: number }>(
          pgx.admin,
          sql`select version as v from policy_heads where org_id = ${ten.B.org}::uuid`,
        )
      )[0]?.v ?? 0;
    // One publish in between: decided again, once, under the new version (which denies).
    const v0 = await head();
    const r = await propose("B", undefined, { wrap: racing(1, [DENY_ALL]) });
    expect(publishes).toBe(1);
    expect(r.decision).toBe("DENY");
    expect((await state(r.actionId)).a.policyVersion).toBe(v0 + 1);
    // A publisher that always wins: policy_changed, and nothing is written.
    publishes = 0;
    const before = await queryRows(
      pgx.admin,
      sql`select (select count(*) from actions)::text as a, (select count(*) from action_events)::text as e, (select count(*) from jobs)::text as j`,
    );
    const lost = await propose("B", "lost", { wrap: racing(99, [ALLOW_CMS]) }).catch(
      (e: unknown) => e,
    );
    expect(lost).toBeInstanceOf(ActionError);
    expect((lost as ActionError).code).toBe("policy_changed");
    expect(publishes).toBe(2);
    expect(
      await queryRows(
        pgx.admin,
        sql`select (select count(*) from actions)::text as a, (select count(*) from action_events)::text as e, (select count(*) from jobs)::text as j`,
      ),
    ).toEqual(before);
    // The same key proposed four times at once under ALLOW: one action, one job, one answer.
    const same = await Promise.all(Array.from({ length: 4 }, () => propose("B", "same-key")));
    expect(new Set(same.map((x) => x.actionId)).size).toBe(1);
    expect(same.filter((x) => x.created)).toHaveLength(1);
    expect(same.map((x) => x.decision)).toEqual(["ALLOW", "ALLOW", "ALLOW", "ALLOW"]);
    const one = await state(same[0]?.actionId ?? "");
    expect([one.ev.length, one.js.length]).toEqual([2, 1]);
    // Concurrent proposals under one version all carry it.
    const v = await head();
    const many = await Promise.all(Array.from({ length: 6 }, () => propose("B")));
    for (const m of many) {
      expect(m.decision).toBe("ALLOW");
      expect((await state(m.actionId)).a.policyVersion).toBe(v);
    }
  });
});

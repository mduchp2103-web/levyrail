// REAL POSTGRES: receipt_publications (migration 0097; ADR-005 §2.11, api-spec §6.6, issue #191
// item 11) under role levyrail_app. Every case makes its own two tenants (A, B), each with its
// own site, agent, user, budget and keys.
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  actions,
  apiKeys,
  cmsDrafts,
  jobs,
  receiptPublications,
  verificationResults,
  withOrg,
} from "../src/index.js";
import { T0, action, authorize, hex, move, queue, workflow } from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

type Row = [check: string, result: "pass" | "fail" | "unknown", addressClass: string | null];
interface State {
  is_public: boolean;
  public_id: string | null;
  /** As text, to the microsecond. */
  occurred_at: string;
}
const PUBLIC_PAGE: Row = ["http_check", "pass", "public"];
const mint = () => randomBytes(16).toString("base64url");

describePg("receipt_publications (0097, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `RpA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `RpB${k}`, 1_000_000n),
    ];
  };
  /** A delegated action with this plan, reported `succeeded` by its agent (self-reported). */
  const delegated = async (t: DelegatedTenant, plan: string[] = ["http_check"]) => {
    const s = await startDelegated(app, t, t.keys[0], { plan });
    await reportDelegated(app, s, "succeeded");
    return s.action;
  };
  /** A managed cms_post action whose execution ended SUCCEEDED at dispatch. */
  const managed = async (t: DelegatedTenant) => {
    const name = `m${String(++n)}`;
    await pgx.admin
      .insert(cmsDrafts)
      .values({ orgId: t.org, siteId: t.site, postId: String(1000 + n) });
    return withOrg(app, t.org, async (tx) => {
      const a = await action(tx, t, await workflow(tx, t, name), name);
      await authorize(tx, t, a);
      await queue(tx, t, a);
      await move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING");
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId: a.id,
        axis: "execution",
        fromStatus: "DISPATCHING",
        toStatus: "SUCCEEDED",
        actorKind: "system",
        source: "dispatch",
        occurredAt: T0,
      });
      return a.id;
    });
  };
  /** One verifier run as `recordVerification` writes it: the rows of one job and their event. */
  const run = (t: DelegatedTenant, actionId: string, rows: Row[], to = "VERIFIED") =>
    withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 })
        .returning();
      const stored = await tx
        .insert(verificationResults)
        .values(
          rows.map(([check, result, addressClass]) => ({
            orgId: t.org,
            actionId,
            jobId: job?.id ?? "",
            check,
            result,
            addressClass,
            evidence:
              check === "connector_read"
                ? { provider: "stripe", object_id: `obj-${String(++n)}` }
                : {},
            checkedAt: T0,
          })),
        )
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, actionId));
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: to,
        actorKind: "system",
        source: "verifier",
        data: { results: stored.map((r) => r.id) },
        occurredAt: T0,
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
    });
  /** A delegated action verified by one public page check: eligible. */
  const eligible = async (t: DelegatedTenant) => {
    const id = await delegated(t);
    await run(t, id, [PUBLIC_PAGE]);
    return id;
  };
  /** The selection, in the session of `t`'s org, as `user` (default: `t`'s own user). */
  const set = async (
    t: DelegatedTenant,
    actionId: string,
    isPublic: boolean,
    publicId: string | null = mint(),
    user = t.user,
  ): Promise<State> => {
    const [r] = await withOrg(app, t.org, (tx) =>
      queryRows<State>(
        tx,
        sql`select is_public, public_id, occurred_at::text as occurred_at
                from set_receipt_publication(${actionId}::uuid, ${user}::uuid, ${isPublic}, ${publicId})`,
      ),
    );
    if (r === undefined) throw new Error("no row");
    return r;
  };
  /** The public lookup: no org in the session, as the public route calls it. */
  const lookup = (publicId: string) =>
    queryRows<{ org_id: string; action_id: string }>(
      app,
      sql`select * from public_receipt_action(${publicId})`,
    );
  const rowsOf = (actionId: string) =>
    queryRows<{ public: boolean; public_id: string | null }>(
      pgx.admin,
      sql`select public, public_id from receipt_publications where action_id = ${actionId} order by seq`,
    );

  it("publish, read, publish again, withdraw, publish anew: the latest row is the state", async () => {
    const [a, b] = await pair();
    const id = await eligible(a);
    const other = await eligible(b);
    const [id1, id2, id3] = [mint(), mint(), mint()];
    // Never selected: a withdrawal writes nothing and answers with the clock of the call.
    const before = Date.now();
    const none = await set(a, id, false);
    expect(none).toMatchObject({ is_public: false, public_id: null });
    expect(Date.parse(none.occurred_at)).toBeGreaterThanOrEqual(before - 60_000);
    expect(await rowsOf(id)).toEqual([]);

    const first = await set(a, id, true, id1);
    expect(first).toMatchObject({ is_public: true, public_id: id1 });
    expect(await lookup(id1)).toEqual([{ org_id: a.org, action_id: id }]);
    // A second click does not rotate the link: the standing row comes back, nothing is written.
    expect(await set(a, id, true, id2)).toEqual(first);
    expect(await lookup(id2)).toEqual([]);
    expect(await rowsOf(id)).toEqual([{ public: true, public_id: id1 }]);

    const gone = await set(a, id, false);
    expect(gone).toMatchObject({ is_public: false, public_id: null });
    expect(await lookup(id1)).toEqual([]);
    // Withdrawn twice: nothing more is written, and the time is the withdrawal's.
    expect(await set(a, id, false)).toEqual(gone);
    expect(await rowsOf(id)).toHaveLength(2);

    // Published again: a new id; the old one never comes back, for this action or any other.
    expect(await set(a, id, true, id3)).toMatchObject({ is_public: true, public_id: id3 });
    expect(await lookup(id3)).toEqual([{ org_id: a.org, action_id: id }]);
    expect(await lookup(id1)).toEqual([]);
    await expectDbError(set(b, other, true, id1), /receipt_publications_public_id_unique/);
    await expectDbError(
      set(a, id, false).then(() => set(a, id, true, id1)),
      /public_id_unique/,
    );
    // B's action is untouched by all of it, and has its own link.
    expect(await rowsOf(other)).toEqual([]);
    const bId = mint();
    await set(b, other, true, bId);
    expect(await lookup(bId)).toEqual([{ org_id: b.org, action_id: other }]);
  });

  it("only an eligible action is published: each gate refuses with not_publishable and writes nothing", async () => {
    const [a, b] = await pair();
    const cases: Record<string, string> = {};
    for (const t of [a, b]) {
      const tag = t === a ? "A" : "B";
      // Proposed and held, never executed.
      cases[`${tag} not executed`] = (
        await startDelegated(app, t, t.keys[1], { plan: ["http_check"], token: false })
      ).action;
      // Reported by the agent, never checked: self_reported.
      cases[`${tag} self-reported`] = await delegated(t);
      // Checked and failed, then nothing more.
      const failed = await delegated(t);
      await run(t, failed, [["http_check", "fail", "public"]], "FAILED");
      cases[`${tag} failed check`] = failed;
      // Verified on a development address only.
      const dev = await delegated(t);
      await run(t, dev, [["http_check", "pass", "dev_allowed"]]);
      cases[`${tag} dev_allowed`] = dev;
      // One public page and one development page.
      const mixed = await delegated(t, ["http_check", "public_url"]);
      await run(t, mixed, [PUBLIC_PAGE, ["public_url", "pass", "dev_allowed"]]);
      cases[`${tag} public and dev_allowed`] = mixed;
      // Verified by a connector read only: no row carries an address class.
      const connector = await delegated(t, ["connector_read"]);
      await run(t, connector, [["connector_read", "pass", null]]);
      cases[`${tag} connector only`] = connector;
      // VERIFIED on its plan, but the event also rests on a row that did not pass.
      const extra = await delegated(t);
      await run(t, extra, [PUBLIC_PAGE, ["public_url", "unknown", null]]);
      cases[`${tag} a cited row that is not pass`] = extra;
      // A WordPress post read back, whose public page was reached on a development address.
      const post = await managed(t);
      await run(t, post, [
        ["rest_readback", "pass", null],
        ["public_url", "pass", "dev_allowed"],
      ]);
      cases[`${tag} cms_post dev page`] = post;
    }
    for (const [name, id] of Object.entries(cases)) {
      const t = name.startsWith("A") ? a : b;
      await expectDbError(set(t, id, true), /^not_publishable: /).catch((e: unknown) => {
        throw new Error(name, { cause: e });
      });
      expect(await rowsOf(id), name).toEqual([]);
    }
    // The controls, in both tenants: a public page check; a connector read next to one; a
    // WordPress post with both of its checks.
    for (const t of [a, b]) {
      const withConnector = await delegated(t, ["connector_read", "http_check"]);
      await run(t, withConnector, [["connector_read", "pass", null], PUBLIC_PAGE]);
      const post = await managed(t);
      await run(t, post, [
        ["rest_readback", "pass", null],
        ["public_url", "pass", "public"],
      ]);
      for (const id of [await eligible(t), withConnector, post]) {
        const pid = mint();
        expect(await set(t, id, true, pid)).toMatchObject({ is_public: true, public_id: pid });
        expect(await lookup(pid)).toEqual([{ org_id: t.org, action_id: id }]);
      }
    }
  });

  it("a cms_post needs its read-back and its public page, whatever its plan says", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      const post = await managed(t);
      // The owner gives the post a plan without the read-back (triggers off: the column is fixed).
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`update actions set planned_checks = '{public_url}' where id = ${post}::uuid`,
        );
      });
      await run(t, post, [["public_url", "pass", "public"]]);
      const [row] = await queryRows<{ v: string; level: string }>(
        pgx.admin,
        sql`select verification_status as v, evidence_level as level from actions where id = ${post}::uuid`,
      );
      expect(row).toEqual({ v: "VERIFIED", level: "verified" });
      await expectDbError(set(t, post, true), /^not_publishable: /);
    }
  });

  it("the gates are read again at every public read: a later failed check hides the receipt, without a row", async () => {
    const [a, b] = await pair();
    const id = await eligible(a);
    const other = await eligible(b);
    const [pa, pb] = [mint(), mint()];
    await set(a, id, true, pa);
    await set(b, other, true, pb);
    await run(a, id, [["http_check", "fail", "public"]], "FAILED");
    expect(await lookup(pa)).toEqual([]);
    expect(await lookup(pb)).toEqual([{ org_id: b.org, action_id: other }]);
    expect(await rowsOf(id)).toEqual([{ public: true, public_id: pa }]);
    // Selecting it again now is refused; withdrawing still works.
    await expectDbError(set(a, id, true), /^not_publishable: /);
    // Verified again by a later run: the same link shows the receipt again.
    await run(a, id, [PUBLIC_PAGE]);
    expect(await lookup(pa)).toEqual([{ org_id: a.org, action_id: id }]);
    // Verified once more, this time on a development address: VERIFIED, and not public.
    await run(a, id, [["http_check", "pass", "dev_allowed"]]);
    expect(await lookup(pa)).toEqual([]);
    await run(a, id, [PUBLIC_PAGE]);
    expect(await lookup(pa)).toEqual([{ org_id: a.org, action_id: id }]);
    expect(await set(a, id, false)).toMatchObject({ is_public: false, public_id: null });
    expect(await lookup(pa)).toEqual([]);
  });

  it("evidence ids that are not uuids are a plain no, never an error on the public read", async () => {
    const [a, b] = await pair();
    const id = await eligible(a);
    const other = await eligible(b);
    const [pa, pb] = [mint(), mint()];
    await set(a, id, true, pa);
    await set(b, other, true, pb);
    // The event trigger lets only uuids in, so the owner writes the value with the triggers off.
    for (const bad of [`["not-a-uuid"]`, `[null]`, `[7]`, `[{}]`, `[]`, `"x"`]) {
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`
          update action_events set data = jsonb_build_object('results', ${bad}::jsonb)
           where action_id = ${id}::uuid and axis = 'verification'`);
      });
      expect(await lookup(pa), bad).toEqual([]);
      await expectDbError(set(a, id, true), /^not_publishable: /);
    }
    expect(await lookup(pb)).toEqual([{ org_id: b.org, action_id: other }]);
  });

  it("the latest row is the one with the highest seq, whatever the clock says", async () => {
    const [a, b] = await pair();
    const id = await eligible(a);
    const other = await eligible(b);
    const [id1, id2, pb] = [mint(), mint(), mint()];
    await set(a, id, true, id1);
    await set(a, id, false);
    await set(b, other, true, pb);
    const retime = (expr: ReturnType<typeof sql>) =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`update receipt_publications set occurred_at = ${expr} where action_id = ${id}::uuid`,
        );
      });
    // Both rows of A at one instant (two rows can share a clock value): still withdrawn.
    await retime(sql`'2026-12-01T00:00:00Z'::timestamptz`);
    expect(await lookup(id1)).toEqual([]);
    expect(await set(a, id, false)).toMatchObject({ is_public: false, public_id: null });
    expect(await rowsOf(id)).toHaveLength(2);
    // The clock running backwards: the first row (public) now has the latest time. Still withdrawn.
    await retime(sql`'2026-12-01T00:00:00Z'::timestamptz - seq * interval '1 hour'`);
    expect(await lookup(id1)).toEqual([]);
    // So publishing writes a row with the new id, and the same holds the other way round.
    expect(await set(a, id, true, id2)).toMatchObject({ is_public: true, public_id: id2 });
    await retime(sql`'2026-12-01T00:00:00Z'::timestamptz - seq * interval '1 hour'`);
    expect(await lookup(id2)).toEqual([{ org_id: a.org, action_id: id }]);
    expect(await lookup(id1)).toEqual([]);
    expect(await set(a, id, true)).toMatchObject({ is_public: true, public_id: id2 });
    expect(await rowsOf(id)).toHaveLength(3);
    expect(await lookup(pb)).toEqual([{ org_id: b.org, action_id: other }]);
  });

  it("concurrent selections of one action write one row: every caller gets the same id", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      const id = await eligible(t);
      const ids = Array.from({ length: 8 }, mint);
      const got = await Promise.all(ids.map((pid) => set(t, id, true, pid)));
      const rows = await rowsOf(id);
      expect(rows).toHaveLength(1);
      expect(new Set(got.map((g) => g.public_id))).toEqual(new Set([rows[0]?.public_id]));
      expect(ids).toContain(rows[0]?.public_id);
      // And concurrent withdrawals write one withdrawal.
      const off = await Promise.all(ids.map(() => set(t, id, false)));
      expect(await rowsOf(id)).toHaveLength(2);
      expect(new Set(off.map((g) => g.occurred_at)).size).toBe(1);
    }
  });

  it("an erased org has no public receipt: the link dies and no new one is made", async () => {
    const [a, b] = await pair();
    const id = await eligible(a);
    const other = await eligible(b);
    const [pa, pb] = [mint(), mint()];
    await set(a, id, true, pa);
    await set(b, other, true, pb);
    // The marker `erase_account()` leaves (triggers off: its request row needs a person).
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id)
            values (${a.org}::uuid, now(), gen_random_uuid())`,
      );
    });
    expect(await lookup(pa)).toEqual([]);
    await expectDbError(set(a, id, true), /^not_publishable: /);
    expect(await lookup(pb)).toEqual([{ org_id: b.org, action_id: other }]);
  });

  it("a sandbox action is sandbox_receipt_not_public, verified or not, and nothing is written", async () => {
    const [a, b] = await pair();
    for (const t of [a, b]) {
      const tag = `rp${String(++n).padStart(6, "0")}`;
      const [k] = await pgx.admin
        .insert(apiKeys)
        .values({
          orgId: t.org,
          prefix: `lr_test_${tag}`,
          secretHash: hex(tag),
          scopes: ["actions:write"],
          agentId: t.agent,
          sandbox: true,
        })
        .returning({ id: apiKeys.id });
      const [bud] = await withOrg(app, t.org, (tx) =>
        queryRows<{ id: string }>(
          tx,
          sql`select ensure_sandbox_budget('USD', 10000::numeric) as id`,
        ),
      );
      const box = { ...t, budget: bud?.id ?? "" };
      const s = await startDelegated(app, box, k?.id ?? "", {
        cap: 100n,
        plan: ["http_check"],
        sandbox: true,
      });
      await expectDbError(set(t, s.action, true), /^sandbox_receipt_not_public: /);
      await reportDelegated(app, s, "succeeded");
      await run(t, s.action, [PUBLIC_PAGE]);
      await expectDbError(set(t, s.action, true), /^sandbox_receipt_not_public: /);
      expect(await rowsOf(s.action)).toEqual([]);
      // Even a public row put there with the triggers off shows nothing: the read has the gate.
      const forced = mint();
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`insert into receipt_publications (id, org_id, action_id, public, public_id, actor_user_id)
              values (gen_random_uuid(), ${t.org}::uuid, ${s.action}::uuid, true, ${forced}, ${t.user}::uuid)`,
        );
      });
      expect(await lookup(forced)).toEqual([]);
      // A withdrawal is still a plain answer.
      expect(await set(t, s.action, false)).toMatchObject({ is_public: false, public_id: null });
      // The real action of the same org is published as usual.
      const real = await eligible(t);
      expect(await set(t, real, true)).toMatchObject({ is_public: true });
    }
  });

  it("two tenants: another org's action is action_not_found, its rows are unseen, and the id format is checked", async () => {
    const [a, b] = await pair();
    const id = await eligible(a);
    const other = await eligible(b);
    const pa = mint();
    await set(a, id, true, pa);
    // B's session, B's user, A's action: the same answer as an unknown action, for both verbs.
    for (const isPublic of [true, false]) {
      await expectDbError(set(b, id, isPublic), /^action_not_found: no such action$/);
      await expectDbError(
        set(b, crypto.randomUUID(), isPublic),
        /^action_not_found: no such action$/,
      );
    }
    // A's session with B's user (an id from a request body would do this), or no user.
    await expectDbError(set(a, id, false, null, b.user), /not a user of the organization/);
    await expectDbError(
      withOrg(app, a.org, (tx) =>
        tx.execute(sql`select * from set_receipt_publication(${id}::uuid, null, false, null)`),
      ),
      /not a user of the organization/,
    );
    // No org in the session at all.
    await expectDbError(
      app.execute(
        sql`select * from set_receipt_publication(${id}::uuid, ${a.user}::uuid, false, null)`,
      ),
      /not a user of the organization/,
    );
    expect(await rowsOf(id)).toEqual([{ public: true, public_id: pa }]);
    expect(await lookup(pa)).toEqual([{ org_id: a.org, action_id: id }]);
    // Each org reads its own rows only.
    const seen = (t: DelegatedTenant) =>
      withOrg(app, t.org, (tx) =>
        tx.select({ action: receiptPublications.actionId }).from(receiptPublications),
      );
    expect(await seen(a)).toEqual([{ action: id }]);
    expect(await seen(b)).toEqual([]);
    // The id: 22 base64url characters whose last one is A, Q, g or w.
    for (const bad of [
      null,
      "",
      "short",
      `${mint()}A`,
      `${mint().slice(0, 21)}B`,
      `${"!".repeat(21)}A`,
    ])
      await expectDbError(set(b, other, true, bad), /^public_id_invalid: /);
    expect(await rowsOf(other)).toEqual([]);
    for (const bad of [
      "",
      "x",
      `${pa}x`,
      pa.toLowerCase() === pa ? pa.toUpperCase() : pa.toLowerCase(),
    ])
      expect(await lookup(bad)).toEqual([]);
  });

  it("the table is written by the function only: no direct write for the app, append-only for the owner, and the gates hold for the owner too", async () => {
    const [a, b] = await pair();
    const id = await eligible(a);
    const plain = await delegated(b);
    const pa = mint();
    await set(a, id, true, pa);
    const insert = (
      db: Db,
      t: DelegatedTenant,
      actionId: string,
      user: string,
      pid: string | null,
    ) =>
      db.insert(receiptPublications).values({
        orgId: t.org,
        actionId,
        public: pid !== null,
        publicId: pid,
        actorUserId: user,
      });
    await expectDbError(
      withOrg(app, a.org, (tx) => insert(tx, a, id, a.user, mint())),
      /permission denied for table receipt_publications/,
    );
    await expectDbError(
      withOrg(app, a.org, (tx) => tx.update(receiptPublications).set({ public: false })),
      /permission denied for table receipt_publications/,
    );
    await expectDbError(
      withOrg(app, a.org, (tx) => tx.delete(receiptPublications)),
      /permission denied for table receipt_publications/,
    );
    await expectDbError(
      withOrg(app, a.org, (tx) => tx.execute(sql`select receipt_publishable(${id}::uuid)`)),
      /permission denied for function receipt_publishable/,
    );
    // The owner: no update, no delete; an ineligible action, another org's action or user refuse.
    await expectDbError(
      pgx.admin.update(receiptPublications).set({ publicId: mint() }),
      /append-only/,
    );
    await expectDbError(pgx.admin.delete(receiptPublications), /append-only/);
    await expectDbError(insert(pgx.admin, b, plain, b.user, mint()), /^not_publishable: /);
    await expectDbError(
      insert(pgx.admin, b, id, b.user, mint()),
      /cross-tenant reference: action_id/,
    );
    await expectDbError(
      insert(pgx.admin, a, id, b.user, null),
      /cross-tenant reference: actor_user_id/,
    );
    // A row that is public has an id, and a withdrawal has none.
    await expectDbError(
      insert(pgx.admin, a, id, a.user, "not-an-id"),
      /receipt_publications_public_id/,
    );
    await expectDbError(
      pgx.admin.insert(receiptPublications).values({
        orgId: a.org,
        actionId: id,
        public: false,
        publicId: mint(),
        actorUserId: a.user,
      }),
      /receipt_publications_public_id/,
    );
    // The time is the database's, whatever the writer supplies.
    await pgx.admin.insert(receiptPublications).values({
      orgId: a.org,
      actionId: id,
      public: false,
      publicId: null,
      actorUserId: a.user,
      occurredAt: new Date("2001-01-01T00:00:00Z"),
    });
    const [last] = await queryRows<{ recent: boolean }>(
      pgx.admin,
      sql`select occurred_at > now() - interval '1 minute' as recent
            from receipt_publications where action_id = ${id}::uuid order by seq desc limit 1`,
    );
    expect(last?.recent).toBe(true);
    expect(await lookup(pa)).toEqual([]);
  });

  it("an agency does not publish for its client: the action is of exactly the session's org", async () => {
    const [client, agency] = await pair();
    await pgx.admin.execute(
      sql`update organizations set parent_org_id = ${agency.org}::uuid where id = ${client.org}::uuid`,
    );
    const id = await eligible(client);
    await expectDbError(set(agency, id, true), /^action_not_found: no such action$/);
    const pid = mint();
    await set(client, id, true, pid);
    await expectDbError(set(agency, id, false), /^action_not_found: no such action$/);
    expect(await lookup(pid)).toEqual([{ org_id: client.org, action_id: id }]);
  });
});

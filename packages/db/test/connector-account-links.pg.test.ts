// REAL POSTGRES: the public links that rest on a connector account (ADR-037 §2, "A later revoke or
// reconnect does not end the page"; §6 point 4; migration 0159). A page rests on an account when a
// passed connector_read its receipt cites names that account, or, for a row with no recorded
// account, when 0157's derivation names it. Revoking leaves every page; revoking with "withdraw
// the public links" withdraws exactly those of the session's org resting on that account, by an
// owner or admin only, in the revoke's own transaction. Every case makes its own tenants A and B.
import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CheckOutcome,
  type Db,
  actionEvents,
  actions,
  connectorAccountPublicLinks,
  findPublicReceiptAction,
  jobs,
  recordVerification,
  revokeConnectorAccount,
  setReceiptPublication,
  verificationResults,
  withOrg,
} from "../src/index.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  move,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import {
  type DelegatedTenant,
  delegatedTenant,
  reportDelegated,
  startDelegated,
} from "./delegated-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const HOUR = 3_600_000;
const NOW = Date.now();
const at = (hours: number) => new Date(NOW + hours * HOUR);
type Read = {
  account?: string | null;
  checkedAt?: Date;
  /** Another check than connector_read, on a public address (gate (a) of 0097). */
  page?: "public";
  /** The provider the read's evidence names, when not the type's own. */
  read?: string;
  result?: "pass" | "fail";
};

describePg("the public links resting on a connector account (ADR-037, real Postgres)", () => {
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
      await delegatedTenant(pgx, `LkA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `LkB${k}`, 1_000_000n),
    ];
  };
  /** A delegated action of `type` planning one connector read, reported `succeeded`. */
  const delegated = async (t: DelegatedTenant, type = "notion.update_page") => {
    const s = await startDelegated(app, t, t.keys[0], { plan: ["connector_read"], type });
    await reportDelegated(app, s, "succeeded");
    return s.action;
  };
  /** A connector account of `t`'s org, made at `from` and revoked at `until` (history as stored). */
  const account = async (
    t: DelegatedTenant,
    from: Date,
    until: Date | null = null,
    provider = "notion",
    host: string | null = null,
  ) => {
    const id = randomUUID();
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into connector_accounts (id, org_id, provider, label, host, credential_ref, created_by_user_id, created_at, revoked_at, revoked_by_user_id)
          values (${id}::uuid, ${t.org}::uuid, ${provider}, 'Account', ${host}, ${`connector/${id}`}, ${t.user}::uuid,
                  ${from.toISOString()}::timestamptz, ${until?.toISOString() ?? null}::timestamptz,
                  ${until === null ? null : t.user}::uuid)`,
      );
    });
    return id;
  };
  /** The action's snapshot, holding only the payload field that names the read's host. */
  const snapshot = (t: DelegatedTenant, actionId: string, payload: Record<string, string>) =>
    pgx.admin.execute(
      sql`insert into action_snapshots (id, org_id, action_id, schema_version, content, hash)
          values (gen_random_uuid(), ${t.org}::uuid, ${actionId}::uuid, 'levyrail.action.v1',
                  ${JSON.stringify({ payload })}::jsonb, ${"0".repeat(64)})`,
    );
  /** One verifier run as record_verification writes it: the passed reads of one job and their event. */
  const run = (t: DelegatedTenant, actionId: string, reads: Read[]) =>
    withOrg(pgx.admin, t.org, async (tx) => {
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: t.org, kind: "verify", actionId, runAfter: at(-48) })
        .returning();
      const [a] = await tx.select().from(actions).where(eq(actions.id, actionId));
      const provider = a?.type.split(".")[0] ?? "";
      const stored = await tx
        .insert(verificationResults)
        .values(
          reads.map((r) =>
            r.page === undefined
              ? {
                  orgId: t.org,
                  actionId,
                  jobId: job?.id ?? "",
                  check: "connector_read",
                  result: r.result ?? "pass",
                  evidence: { provider: r.read ?? provider, object_id: `obj-${String(++n)}` },
                  checkedAt: r.checkedAt ?? at(0),
                  connectorAccountId: r.account ?? null,
                }
              : {
                  orgId: t.org,
                  actionId,
                  jobId: job?.id ?? "",
                  check: "public_url",
                  result: "pass",
                  addressClass: r.page,
                  evidence: { url: "https://page.example/p" },
                  checkedAt: r.checkedAt ?? at(0),
                },
          ),
        )
        .returning();
      await tx.insert(actionEvents).values({
        orgId: t.org,
        actionId,
        axis: "verification",
        fromStatus: a?.verificationStatus ?? "",
        toStatus: reads.some((r) => r.result === "fail") ? "FAILED" : "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: stored.map((r) => r.id) },
        occurredAt: at(0),
      });
      await tx.execute(sql`select finish_job(${job?.id ?? ""}::uuid, 'cancelled', null)`);
    });
  /** Makes the action's receipt public as `user`; returns its public id. */
  const publish = async (t: DelegatedTenant, actionId: string, user = t.user) => {
    const out = await withOrg(app, t.org, (tx) =>
      setReceiptPublication(tx, { actionId, userId: user, public: true }),
    );
    return out.publicId ?? "";
  };
  const withdrawOne = (t: DelegatedTenant, actionId: string) =>
    withOrg(app, t.org, (tx) =>
      setReceiptPublication(tx, { actionId, userId: t.user, public: false }),
    );
  /** An action read with `reads`, made public; returns its public id. */
  const page = async (t: DelegatedTenant, reads: Read[], type?: string) => {
    const id = await delegated(t, type);
    await run(t, id, reads);
    return { id, publicId: await publish(t, id) };
  };
  const served = async (publicId: string) =>
    (await findPublicReceiptAction(app, publicId)) !== null;
  const links = (t: DelegatedTenant, accountId: string) =>
    withOrg(app, t.org, (tx) => connectorAccountPublicLinks(tx, accountId));
  /** The raw function, as `user` of the session's org `t`. */
  const withdrawSql = async (t: DelegatedTenant, user: string, accountId: string) =>
    (
      await withOrg(app, t.org, (tx) =>
        queryRows<{ n: number }>(
          tx,
          sql`select withdraw_connector_account_links(${user}::uuid, ${accountId}::uuid) as n`,
        ),
      )
    )[0]?.n;
  /** A further user of `t`'s org with `role` (as the table owner: the runtime role cannot set it). */
  const member = async (t: DelegatedTenant, role: "viewer" | "approver" | "admin") =>
    (
      await queryRows<{ id: string }>(
        pgx.admin,
        sql`insert into users (id, org_id, display_name, role)
            values (gen_random_uuid(), ${t.org}::uuid, ${role}, ${role}) returning id`,
      )
    )[0]?.id ?? "";
  const liveAccount = async (accountId: string) =>
    (
      await queryRows<{ live: boolean }>(
        pgx.admin,
        sql`select revoked_at is null as live from connector_accounts where id = ${accountId}::uuid`,
      )
    )[0]?.live;

  /**
   * One org's history: an old Notion account (revoked an hour ago) and the current one. Two pages
   * rest on the current account, one on the old; one read with the current account is not public
   * and one was published and withdrawn.
   */
  const history = async (t: DelegatedTenant) => {
    const old = await account(t, at(-24), at(-1));
    const cur = await account(t, at(-1));
    const one = await page(t, [{ account: cur }]);
    const two = await page(t, [{ account: cur }]);
    const before = await page(t, [{ account: old, checkedAt: at(-2) }]);
    const privateOne = await delegated(t);
    await run(t, privateOne, [{ account: cur }]);
    const gone = await page(t, [{ account: cur }]);
    await withdrawOne(t, gone.id);
    return { old, cur, one, two, before, gone };
  };

  it("counts the session org's public pages resting on its own account; another org's account and an unknown id are 0", async () => {
    const [a, b] = await pair();
    const ha = await history(a);
    const hb = await history(b);
    for (const [t, h] of [
      [a, ha],
      [b, hb],
    ] as const) {
      expect(await links(t, h.cur)).toBe(2);
      // A page resting on another account of the same org is not counted for this one.
      expect(await links(t, h.old)).toBe(1);
    }
    expect(await links(a, hb.cur)).toBe(0);
    expect(await links(b, ha.cur)).toBe(0);
    expect(await links(a, hb.old)).toBe(0);
    expect(await links(a, randomUUID())).toBe(0);
  });

  it("a row with no recorded account counts only for the account 0157 derives at its read", async () => {
    for (const t of await pair()) {
      // Notion: revoked and reconnected; an unrecorded read before the reconnect rests on the old.
      const old = await account(t, at(-24), at(-1));
      const cur = await account(t, at(-1));
      await page(t, [{ checkedAt: at(-2) }]);
      // A page eligible by its public address, with an unrecorded read when no account was live:
      // it rests on no account.
      await page(t, [{ page: "public" }, { checkedAt: at(-30) }]);
      expect([await links(t, old), await links(t, cur)]).toEqual([1, 0]);
      // WooCommerce: two live stores; the derivation names the action's own store only.
      const storeOne = await account(t, at(-24), null, "woocommerce", `one-${t.org}.example`);
      const storeTwo = await account(t, at(-24), null, "woocommerce", `two-${t.org}.example`);
      const id = await delegated(t, "woocommerce.create_product");
      await snapshot(t, id, { store: `two-${t.org}.example` });
      await run(t, id, [{}]);
      const onTwo = await publish(t, id);
      expect([await links(t, storeOne), await links(t, storeTwo)]).toEqual([0, 1]);
      // Withdrawing the links of store one leaves the page of store two served.
      const none = await revokeConnectorAccount(app, t.org, {
        userId: t.user,
        accountId: storeOne,
        withdrawLinks: true,
      });
      expect(none.withdrawn).toBe(0);
      expect(await served(onTwo)).toBe(true);
      const out = await revokeConnectorAccount(app, t.org, {
        userId: t.user,
        accountId: storeTwo,
        withdrawLinks: true,
      });
      expect(out.withdrawn).toBe(1);
      expect(await served(onTwo)).toBe(false);
      // Teams: two tenants, each with a bound team; the read rests on the one bound to its team.
      const tenantOneHost = randomUUID();
      const tenantOne = await account(t, at(-24), null, "teams", tenantOneHost);
      const tenantTwoHost = randomUUID();
      const tenantTwo = await account(t, at(-24), null, "teams", tenantTwoHost);
      const team = randomUUID();
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`insert into connector_account_objects (account_id, org_id, provider, host, object_id, created_at, released_at)
              values (${tenantTwo}::uuid, ${t.org}::uuid, 'teams', ${tenantTwoHost}, ${team}, ${at(-24).toISOString()}::timestamptz, null),
                     (${tenantOne}::uuid, ${t.org}::uuid, 'teams', ${tenantOneHost}, ${randomUUID()}, ${at(-24).toISOString()}::timestamptz, null)`,
        );
      });
      const posted = await delegated(t, "teams.post_message");
      await snapshot(t, posted, { team_id: team });
      await run(t, posted, [{}]);
      await publish(t, posted);
      expect([await links(t, tenantOne), await links(t, tenantTwo)]).toEqual([0, 1]);
    }
  });

  it("a row with no recorded account rests on none when 0157 derives none: two accounts live at the read, or the only one revoked before it", async () => {
    for (const t of await pair()) {
      // Two Notion accounts overlapping at -1.5 (as stored history; the live index allows it).
      const first = await account(t, at(-24), at(-1));
      const second = await account(t, at(-2), at(-0.5));
      await page(t, [{ page: "public" }, { checkedAt: at(-1.5) }]);
      expect([await links(t, first), await links(t, second)]).toEqual([0, 0]);
      // The only account at the read had been revoked before it.
      const shut = await account(t, at(-48), at(-40), "slack");
      await page(t, [{ page: "public" }, { checkedAt: at(-30) }], "slack.post_message");
      expect(await links(t, shut)).toBe(0);
      // Control: the same shape with one account live at the read rests on it.
      await page(t, [{ page: "public" }, { checkedAt: at(-44) }], "slack.post_message");
      expect(await links(t, shut)).toBe(1);
    }
  });

  it("a recorded account counts only where 0157's gate (b) counts it: its host, its provider, live at the read", async () => {
    for (const t of await pair()) {
      // WooCommerce: the page is on store two; a read recording store one's account rests on neither.
      const storeOne = await account(t, at(-24), null, "woocommerce", `r1-${t.org}.example`);
      const storeTwo = await account(t, at(-24), null, "woocommerce", `r2-${t.org}.example`);
      const wrong = await delegated(t, "woocommerce.create_product");
      await snapshot(t, wrong, { store: `r2-${t.org}.example` });
      await run(t, wrong, [{ page: "public" }, { account: storeOne }]);
      const wrongId = await publish(t, wrong);
      expect([await links(t, storeOne), await links(t, storeTwo)]).toEqual([0, 0]);
      const right = await delegated(t, "woocommerce.create_product");
      await snapshot(t, right, { store: `r2-${t.org}.example` });
      await run(t, right, [{ page: "public" }, { account: storeTwo }]);
      const rightId = await publish(t, right);
      expect([await links(t, storeOne), await links(t, storeTwo)]).toEqual([0, 1]);
      const out = await revokeConnectorAccount(app, t.org, {
        userId: t.user,
        accountId: storeOne,
        withdrawLinks: true,
      });
      expect(out.withdrawn).toBe(0);
      expect([await served(wrongId), await served(rightId)]).toEqual([true, true]);
      // Notion: an account revoked before the read, or another provider's account, never makes the
      // page rest on the recorded account.
      const shut = await account(t, at(-24), at(-3));
      await page(t, [{ page: "public" }, { account: shut, checkedAt: at(-2) }]);
      expect(await links(t, shut)).toBe(0);
      const slack = await account(t, at(-24), null, "slack");
      await page(t, [{ page: "public" }, { account: slack }]);
      expect(await links(t, slack)).toBe(0);
      // As 0157: a recorded account of the type's provider counts whatever provider the read's
      // evidence names; this page is served by gate (b) alone.
      const notion = await account(t, at(-1));
      const other = await page(t, [{ account: notion, read: "stripe" }]);
      expect(await served(other.publicId)).toBe(true);
      expect(await links(t, notion)).toBe(1);
      await page(t, [{ page: "public" }, { account: notion }]);
      expect(await links(t, notion)).toBe(2);
      // Created after the read: never.
      const fresh = await account(t, at(1), at(2));
      await page(t, [{ page: "public" }, { account: fresh, checkedAt: at(0) }]);
      expect(await links(t, fresh)).toBe(0);
    }
  });

  it("a failed read, a Teams team released before the read or bound after it, and an unrecorded read of another provider make no page rest on the account", async () => {
    for (const t of await pair()) {
      // A failed read is never cited by a served page; the latest row is made public here as
      // stored (its gates bypassed) so that only the read's result decides.
      const acc = await account(t, at(-24));
      const failed = await delegated(t);
      await run(t, failed, [{ account: acc, result: "fail" }]);
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`insert into receipt_publications (id, org_id, action_id, public, public_id, actor_user_id)
              values (gen_random_uuid(), ${t.org}::uuid, ${failed}::uuid, true, ${randomBytes(16).toString("base64url")}, ${t.user}::uuid)`,
        );
      });
      expect(await links(t, acc)).toBe(0);
      // Control: the same row public with a passed read counts.
      await page(t, [{ account: acc }]);
      expect(await links(t, acc)).toBe(1);
      // Teams: the team was released from the recorded account before the read.
      const host = randomUUID();
      const tenantAcc = await account(t, at(-24), null, "teams", host);
      const team = randomUUID();
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`insert into connector_account_objects (account_id, org_id, provider, host, object_id, created_at, released_at)
              values (${tenantAcc}::uuid, ${t.org}::uuid, 'teams', ${host}, ${team}, ${at(-24).toISOString()}::timestamptz, ${at(-3).toISOString()}::timestamptz)`,
        );
      });
      const released = await delegated(t, "teams.post_message");
      await snapshot(t, released, { team_id: team });
      await run(t, released, [{ page: "public" }, { account: tenantAcc, checkedAt: at(-2) }]);
      await publish(t, released);
      expect(await links(t, tenantAcc)).toBe(0);
      // Control: a read while the team was bound counts.
      const bound = await delegated(t, "teams.post_message");
      await snapshot(t, bound, { team_id: team });
      await run(t, bound, [{ account: tenantAcc, checkedAt: at(-4) }]);
      await publish(t, bound);
      expect(await links(t, tenantAcc)).toBe(1);
      // Bound only after the read: never.
      const lateTeam = randomUUID();
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`insert into connector_account_objects (account_id, org_id, provider, host, object_id, created_at, released_at)
              values (${tenantAcc}::uuid, ${t.org}::uuid, 'teams', ${host}, ${lateTeam}, ${at(1).toISOString()}::timestamptz, null)`,
        );
      });
      const early = await delegated(t, "teams.post_message");
      await snapshot(t, early, { team_id: lateTeam });
      await run(t, early, [{ page: "public" }, { account: tenantAcc, checkedAt: at(0) }]);
      await publish(t, early);
      expect(await links(t, tenantAcc)).toBe(1);
      // A row with no recorded account, for a read of another provider: never derived (0157).
      const derived = await delegated(t);
      await run(t, derived, [{ page: "public" }, { read: "stripe" }]);
      await publish(t, derived);
      expect(await links(t, acc)).toBe(1);
    }
  });

  it("a withdrawal committed between the list and the loop is not counted and not written twice", async () => {
    const [a, b] = await pair();
    const ha = await history(a);
    await history(b);
    // A first connection withdraws page one and holds its action row until released.
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    const first = withOrg(app, a.org, async (tx) => {
      await setReceiptPublication(tx, { actionId: ha.one.id, userId: a.user, public: false });
      locked();
      await held;
    });
    await isLocked;
    // A second connection lists both pages (page one's withdrawal is not committed) and waits on
    // page one's row.
    const second = withdrawSql(a, a.user, ha.cur);
    for (let i = 0; ; i++) {
      const [w] = await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*) as n from pg_stat_activity
             where wait_event_type = 'Lock' and query like '%withdraw_connector_account_links%'`,
      );
      if (w?.n === "1") break;
      if (i > 200) throw new Error("the second withdrawal never waited");
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await first;
    expect(await second).toBe(1);
    const rows = await queryRows<{ public: boolean }>(
      pgx.admin,
      sql`select public from receipt_publications where action_id = ${ha.one.id}::uuid order by seq`,
    );
    expect(rows).toEqual([{ public: true }, { public: false }]);
    expect([await served(ha.one.publicId), await served(ha.two.publicId)]).toEqual([false, false]);
  });

  it("a row naming another org's account (the same-org trigger bypassed) never counts for that account", async () => {
    const [a, b] = await pair();
    const theirs = await account(b, at(-24));
    const id = await delegated(a);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      const [job] = await tx
        .insert(jobs)
        .values({ orgId: a.org, kind: "verify", actionId: id, runAfter: at(-48) })
        .returning();
      const rows = await tx
        .insert(verificationResults)
        .values([
          {
            orgId: a.org,
            actionId: id,
            jobId: job?.id ?? "",
            check: "connector_read",
            result: "pass",
            evidence: { provider: "notion", object_id: "obj-theirs" },
            checkedAt: at(0),
            connectorAccountId: theirs,
          },
          {
            orgId: a.org,
            actionId: id,
            jobId: job?.id ?? "",
            check: "public_url",
            result: "pass",
            addressClass: "public",
            evidence: { url: "https://page.example/p" },
            checkedAt: at(0),
          },
        ])
        .returning();
      await tx.insert(actionEvents).values({
        orgId: a.org,
        actionId: id,
        axis: "verification",
        fromStatus: "PENDING",
        toStatus: "VERIFIED",
        actorKind: "system",
        source: "verifier",
        data: { results: rows.map((r) => r.id) },
        occurredAt: at(0),
      });
      await tx
        .update(actions)
        .set({ verificationStatus: "VERIFIED", evidenceLevel: "verified" })
        .where(eq(actions.id, id));
    });
    const publicId = await publish(a, id);
    expect(await links(a, theirs)).toBe(0);
    expect(await withdrawSql(a, a.user, theirs)).toBe(0);
    expect(await served(publicId)).toBe(true);
  });

  it("a revoke without withdrawing withdraws none: every page stays served (a later revoke does not end the page)", async () => {
    const [a] = await pair();
    const h = await history(a);
    const out = await revokeConnectorAccount(app, a.org, { userId: a.user, accountId: h.cur });
    expect(out.withdrawn).toBe(0);
    expect(out.revokedAt).toBeInstanceOf(Date);
    const off = await revokeConnectorAccount(app, a.org, {
      userId: a.user,
      accountId: h.cur,
      withdrawLinks: false,
    });
    expect(off.withdrawn).toBe(0);
    for (const p of [h.one, h.two, h.before]) expect(await served(p.publicId)).toBe(true);
    expect(await links(a, h.cur)).toBe(2);
  });

  it("a revoke with withdrawing withdraws exactly the pages resting on that account, of that org only; again withdraws 0", async () => {
    const [a, b] = await pair();
    const ha = await history(a);
    const hb = await history(b);
    const before = await queryRows<{ n: string }>(
      pgx.admin,
      sql`select count(*) as n from receipt_publications where org_id = ${b.org}::uuid`,
    );
    const out = await revokeConnectorAccount(app, a.org, {
      userId: a.user,
      accountId: ha.cur,
      withdrawLinks: true,
    });
    expect(out.id).toBe(ha.cur);
    expect(out.revokedAt).toBeInstanceOf(Date);
    expect(out.withdrawn).toBe(2);
    expect([await served(ha.one.publicId), await served(ha.two.publicId)]).toEqual([false, false]);
    // The page resting on the old account, and every page of B, stay.
    expect(await served(ha.before.publicId)).toBe(true);
    for (const p of [hb.one, hb.two, hb.before]) expect(await served(p.publicId)).toBe(true);
    expect(
      await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*) as n from receipt_publications where org_id = ${b.org}::uuid`,
      ),
    ).toEqual(before);
    // The withdrawal is the append-only row set_receipt_publication writes: by this user, no id.
    const rows = await queryRows<{ public: boolean; public_id: string | null; actor: string }>(
      pgx.admin,
      sql`select public, public_id, actor_user_id as actor from receipt_publications
           where action_id = ${ha.one.id}::uuid order by seq`,
    );
    expect(rows).toEqual([
      { public: true, public_id: ha.one.publicId, actor: a.user },
      { public: false, public_id: null, actor: a.user },
    ]);
    expect(await links(a, ha.cur)).toBe(0);
    expect(await links(b, hb.cur)).toBe(2);
    // Again: nothing left to withdraw, through the TS call and the function alike.
    const again = await revokeConnectorAccount(app, a.org, {
      userId: a.user,
      accountId: ha.cur,
      withdrawLinks: true,
    });
    expect(again.withdrawn).toBe(0);
    expect(await withdrawSql(a, a.user, ha.cur)).toBe(0);
    // An admin of B may withdraw B's own.
    const admin = await member(b, "admin");
    expect(await withdrawSql(b, admin, hb.cur)).toBe(2);
    expect(await served(hb.before.publicId)).toBe(true);
  });

  it("A's session withdraws nothing of B: B's account or an unknown id withdraws 0", async () => {
    const [a, b] = await pair();
    await history(a);
    const hb = await history(b);
    expect(await withdrawSql(a, a.user, hb.cur)).toBe(0);
    expect(await withdrawSql(a, a.user, randomUUID())).toBe(0);
    for (const p of [hb.one, hb.two]) expect(await served(p.publicId)).toBe(true);
    // A user of B is not a user of A's session.
    await expectDbError(
      withdrawSql(a, b.user, hb.cur),
      /^receipt publication: the actor is not a user of the organization of this session/,
    );
  });

  it("only an owner or admin withdraws; a refused withdrawal rolls the revoke back with it", async () => {
    const [a, b] = await pair();
    const ha = await history(a);
    const hb = await history(b);
    for (const role of ["viewer", "approver"] as const) {
      const who = await member(a, role);
      await expectDbError(
        withdrawSql(a, who, ha.cur),
        /^receipt publication: only an owner or admin of this org may withdraw a public receipt/,
      );
      await expect(
        revokeConnectorAccount(app, a.org, { userId: who, accountId: ha.cur, withdrawLinks: true }),
      ).rejects.toMatchObject({
        code: "forbidden",
        message: "connector account: only an owner or admin may withdraw public receipts",
      });
      // One transaction: the account is still live and every page still served.
      expect([role, await liveAccount(ha.cur)]).toEqual([role, true]);
      for (const p of [ha.one, ha.two]) expect(await served(p.publicId)).toBe(true);
      expect(await links(a, ha.cur)).toBe(2);
    }
    // The same member may still revoke without withdrawing (the route's role gate is not this one).
    const viewer = await member(b, "viewer");
    const out = await revokeConnectorAccount(app, b.org, { userId: viewer, accountId: hb.cur });
    expect(out.withdrawn).toBe(0);
    expect(await liveAccount(hb.cur)).toBe(false);
    // The owner withdraws.
    expect(await withdrawSql(a, a.user, ha.cur)).toBe(2);
    // A one-off public id from this file never served anything else.
    expect(await served(randomBytes(16).toString("base64url"))).toBe(false);
  });
});

// record_verification (0159): a connector read's reading account is of the org (0156) and of the
// read's own provider, the `provider` of its evidence; another provider's account is refused as
// another org's is. Tenants A and B, each with a Notion and a Slack account.
describePg("the reading account is of the read's provider (0159, real Postgres)", () => {
  type K = "A" | "B";
  const T1 = new Date(T0.getTime() + 1000);
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant>;
  const acc = {} as Record<K, { notion: string; slack: string }>;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.worker;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, `Rp${k}`);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, `Rp${k}`, 30, org));
      const ids = { notion: randomUUID(), slack: randomUUID() };
      for (const [provider, id] of Object.entries(ids))
        await queryRows(
          pgx.admin,
          sql`insert into connector_accounts (id, org_id, provider, label, credential_ref, created_by_user_id)
            values (${id}::uuid, ${org}::uuid, ${provider}, 'Account', ${`connector/${id}`}, ${ten[k].user}::uuid)`,
        );
      acc[k] = ids;
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** An action of `k` brought to SUCCEEDED, and its verify job claimed at T0. */
  const ready = async (k: K) => {
    const t = ten[k];
    const actionId = await withOrg(app, t.org, async (tx) => {
      const name = `rp${String(++n)}`;
      const a = await action(tx, t, await workflow(tx, t, name), name);
      await authorize(tx, t, a);
      await queue(tx, t, a);
      await move(tx, t.org, a.id, "execution", "QUEUED", "DISPATCHING");
      await move(tx, t.org, a.id, "execution", "DISPATCHING", "SUCCEEDED");
      return a.id;
    });
    const [j] = await withOrg(app, t.org, (tx) =>
      tx.insert(jobs).values({ orgId: t.org, kind: "verify", actionId, runAfter: T0 }).returning(),
    );
    const got = await queryRows<{ job_id: string; claim_token: string }>(
      app,
      sql`select job_id, claim_token from claim_jobs(50, ${T0.toISOString()}::timestamptz, 60, array['verify'])`,
    );
    const mine = got.find((r) => r.job_id === j?.id);
    if (mine === undefined) throw new Error("the job was not claimed");
    return { jobId: mine.job_id, claimToken: mine.claim_token, orgId: t.org, actionId };
  };
  const read = (provider: string, connectorAccountId: string): CheckOutcome => ({
    check: "connector_read",
    result: "pass",
    evidence: { provider, object_id: randomUUID() },
    checkedAt: T1,
    connectorAccountId,
  });
  const stored = (actionId: string) =>
    pgx.admin
      .select({ account: verificationResults.connectorAccountId })
      .from(verificationResults)
      .where(eq(verificationResults.actionId, actionId));

  it("an org's own account of another provider is refused and nothing is written; the read's own provider is stored", async () => {
    for (const k of ["A", "B"] as const) {
      const wrong = await ready(k);
      await expectDbError(
        withOrg(app, ten[k].org, (tx) =>
          recordVerification(tx, wrong, [read("notion", acc[k].slack)], T1),
        ),
        /^cross-tenant reference: connector_account_id belongs to another organization/,
      );
      expect(await stored(wrong.actionId)).toEqual([]);
      for (const provider of ["notion", "slack"] as const) {
        const right = await ready(k);
        expect(
          await withOrg(app, ten[k].org, (tx) =>
            recordVerification(tx, right, [read(provider, acc[k][provider])], T1),
          ),
        ).not.toBe("claim_lost");
        expect([provider, await stored(right.actionId)]).toEqual([
          provider,
          [{ account: acc[k][provider] }],
        ]);
      }
    }
  });

  it("a read whose evidence names no provider (an unknown read: a pass must name one) records its account", async () => {
    for (const k of ["A", "B"] as const) {
      const job = await ready(k);
      const check: CheckOutcome = {
        check: "connector_read",
        result: "unknown",
        evidence: { object_id: randomUUID() },
        checkedAt: T1,
        connectorAccountId: acc[k].slack,
      };
      expect(
        await withOrg(app, ten[k].org, (tx) => recordVerification(tx, job, [check], T1)),
      ).not.toBe("claim_lost");
      expect(await stored(job.actionId)).toEqual([{ account: acc[k].slack }]);
    }
  });

  it("the other org's account of the same provider is still refused, as by 0156", async () => {
    const job = await ready("A");
    await expectDbError(
      withOrg(app, ten.A.org, (tx) =>
        recordVerification(tx, job, [read("notion", acc.B.notion)], T1),
      ),
      /^cross-tenant reference: connector_account_id belongs to another organization/,
    );
    expect(await stored(job.actionId)).toEqual([]);
  });
});

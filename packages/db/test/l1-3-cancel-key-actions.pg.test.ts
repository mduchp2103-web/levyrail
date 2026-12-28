// REAL POSTGRES, L1-3 (round 5, attacker, low): revoking a stolen key left its open actions, so its
// proposals still held the budget and could still be approved. `cancelOpenActionsOfKey` cancels,
// as a person of the key's org, every action the key proposed that has not started: pending, or
// authorized and not yet claimed. Each is a normal cancel (blueprint §4.2): its event, its open
// jobs closed and its hold released, in its own savepoint. One the worker claimed is skipped and
// named. Under role levyrail_app; two tenants, two keys and two sites.
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import type { CmsPost, CmsReader } from "@levyrail/contracts";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  cancelOpenActionsOfKey,
  cmsDrafts,
  claimJobs,
  decideApproval,
  openWorkflow,
  proposeAction,
  proposeGenericAction,
  withOrg,
} from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
const HOUR = 3_600_000;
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

describePg("L1-3: cancelling what a revoked key has open (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant>;
  const registry = createRegistry([httpRequestAdapter]);
  let n = 0;

  /** A pending, delegated http.request of tenant k proposed with its key `key`. */
  const propose = (k: K, key: 0 | 1) => {
    const now = new Date();
    return withOrg(app, ten[k].org, (tx) =>
      proposeGenericAction(
        tx,
        { orgId: ten[k].org, agentId: ten[k].agent },
        {
          idempotencyKey: `l13-${String(++n)}`,
          type: "http.request",
          payload: {
            method: "POST",
            url: `https://api.example.com/v1/orders/${String(n)}`,
            summary: "Create an order",
          },
          estimate: { amount_micros: "100000", currency: "USD" },
          expiresAt: new Date(Math.floor(now.getTime() / 1000) * 1000 + HOUR),
          maxExpiresAt: new Date(now.getTime() + 7 * 24 * HOUR),
          registry,
          refuseUnderKillSwitch: true,
          apiKeyId: ten[k].keys[key],
        },
        now,
      ),
    );
  };
  /** A managed cms.publish_post of tenant k on its site, proposed with its key `key`. */
  const proposeManaged = (k: K, key: 0 | 1) => {
    const idem = `l13m-${String(++n)}`;
    const now = new Date();
    return withOrg(app, ten[k].org, async (tx) => {
      const p = { orgId: ten[k].org, agentId: ten[k].agent };
      const w = await openWorkflow(
        tx,
        p,
        { idempotencyKey: `w-${idem}`, siteId: ten[k].site },
        now,
      );
      return proposeAction(
        tx,
        cms,
        p,
        {
          idempotencyKey: idem,
          workflowId: w.workflowId,
          title: "t",
          content: idem,
          expiresAt: new Date(now.getTime() + HOUR),
          apiKeyId: ten[k].keys[key],
        },
        now,
      );
    });
  };
  const approve = async (k: K, actionId: string) => {
    const hash = (
      await queryRows<{ h: string }>(
        pgx.admin,
        sql`select snapshot_hash as h from actions where id = ${actionId}::uuid`,
      )
    )[0]?.h;
    return withOrg(app, ten[k].org, (tx) =>
      decideApproval(
        tx,
        { orgId: ten[k].org, userId: ten[k].user },
        actionId,
        { decision: "approve", snapshotHash: hash ?? "" },
        new Date(),
      ),
    );
  };
  const cancelAs = (k: K, key: string, o: Parameters<typeof cancelOpenActionsOfKey>[4] = {}) =>
    withOrg(app, ten[k].org, (tx) =>
      cancelOpenActionsOfKey(tx, { orgId: ten[k].org, userId: ten[k].user }, key, new Date(), o),
    );
  const uuids = (ids: string[]) => `{${ids.join(",")}}`;
  const states = async (ids: string[]) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select authorization_status || '/' || execution_status as s from actions
             where id = any(${uuids(ids)}::uuid[])
             order by array_position(${uuids(ids)}::uuid[], id)`,
      )
    ).map((r) => r.s);
  const count = async (q: SQL) => (await queryRows<{ n: number }>(pgx.admin, q))[0]?.n ?? 0;
  const held = (k: K) =>
    count(
      sql`select count(*)::int as n from cost_reservations
           where org_id = ${ten[k].org}::uuid and status = 'RESERVED'`,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const)
      ten[k] = await delegatedTenant(pgx, `L13${k}`, 1_000_000_000n);
    // The fixture gives each site one free draft; A's two managed publishes need two.
    await pgx.admin
      .insert(cmsDrafts)
      .values({ orgId: ten.A.org, siteId: ten.A.site, postId: "200" });
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("cancels the key's pending, authorized and queued actions, releases their holds, skips a claimed one and touches nothing else", async () => {
    // A's key 0 (stolen). First a managed publish whose dispatch the worker claims.
    const claimed = await proposeManaged("A", 0);
    await approve("A", claimed.actionId);
    const jobs = await claimJobs(pgx.worker, new Date(Date.now() + 1000), 600, 1, ["dispatch"]);
    expect(jobs.map((j) => j.actionId)).toEqual([claimed.actionId]);
    // Then two pending delegated, one authorized delegated and one managed queued (job open).
    const pending = [await propose("A", 0), await propose("A", 0)];
    const authorized = await propose("A", 0);
    await approve("A", authorized.actionId);
    const queued = await proposeManaged("A", 0);
    await approve("A", queued.actionId);
    // A's key 1: one pending. B: one pending of its own key 0.
    const other = await propose("A", 1);
    const b = await propose("B", 0);
    const heldA = await held("A");
    const heldB = await held("B");
    expect(await states([authorized.actionId, queued.actionId, claimed.actionId])).toEqual([
      "AUTHORIZED/NOT_STARTED",
      "AUTHORIZED/QUEUED",
      "AUTHORIZED/QUEUED",
    ]);

    const gone = [...pending.map((p) => p.actionId), authorized.actionId, queued.actionId];
    const r = await cancelAs("A", ten.A.keys[0]);
    expect(r).toEqual({ cancelled: 4, skipped: [claimed.actionId], next: null });
    expect(await states(gone)).toEqual(gone.map(() => "CANCELLED/NOT_STARTED"));
    expect(
      await count(
        sql`select count(*)::int as n from action_events
             where action_id = any(${uuids(gone)}::uuid[]) and to_status = 'CANCELLED'`,
      ),
    ).toBe(4);
    // The queued one's dispatch job is closed; the claimed one keeps its claim and its state.
    expect(
      await count(
        sql`select count(*)::int as n from jobs where action_id = ${queued.actionId}::uuid
             and status in ('queued', 'claimed')`,
      ),
    ).toBe(0);
    expect(
      await count(
        sql`select count(*)::int as n from jobs where action_id = ${claimed.actionId}::uuid
             and status = 'claimed'`,
      ),
    ).toBe(1);
    expect(await states([claimed.actionId])).toEqual(["AUTHORIZED/QUEUED"]);
    // The holds of the three delegated ones went back (the managed publishes hold no budget
    // here: they carry no estimate); key 1's and B's stand.
    expect(heldA).toBe(4);
    expect(await held("A")).toBe(heldA - 3);
    expect(await held("B")).toBe(heldB);
    expect(await states([other.actionId, b.actionId])).toEqual([
      "PENDING/NOT_STARTED",
      "PENDING/NOT_STARTED",
    ]);
    // Repeating finds only the claimed one again: nothing more is cancelled.
    expect(await cancelAs("A", ten.A.keys[0])).toEqual({
      cancelled: 0,
      skipped: [claimed.actionId],
      next: null,
    });
  });

  it("another org's key is not reached: B's key named under A's org cancels nothing", async () => {
    const b = await propose("B", 1);
    expect(await cancelAs("A", ten.B.keys[1])).toEqual({ cancelled: 0, skipped: [], next: null });
    expect(await states([b.actionId])).toEqual(["PENDING/NOT_STARTED"]);
  });

  it("one call looks at most `limit` actions; the cursor reaches every one", async () => {
    // B's key 0 starts with nothing open, whatever ran before.
    while ((await cancelAs("B", ten.B.keys[0])).next !== null);
    const four = [
      await propose("B", 0),
      await propose("B", 0),
      await propose("B", 0),
      await propose("B", 0),
    ];
    const first = await cancelAs("B", ten.B.keys[0], { limit: 3 });
    expect([first.cancelled, first.skipped, first.next?.id]).toEqual([3, [], four[2]?.actionId]);
    const rest = await cancelAs("B", ten.B.keys[0], {
      limit: 3,
      ...(first.next === null ? {} : { after: first.next }),
    });
    expect(rest).toEqual({ cancelled: 1, skipped: [], next: null });
    expect(await states(four.map((p) => p.actionId))).toEqual(
      four.map(() => "CANCELLED/NOT_STARTED"),
    );
  });

  it("an action that loses a race is skipped; the others are cancelled and the caller's transaction commits them", async () => {
    while ((await cancelAs("A", ten.A.keys[1])).next !== null);
    const three = [await propose("A", 1), await propose("A", 1), await propose("A", 1)];
    const racing = three[1]?.actionId ?? "";
    // Another writer wins on the middle one: its row refuses the cancel's update with 23514, the
    // code a concurrent decision or token meets in the state triggers.
    await pgx.admin.execute(
      sql.raw(`create function l13_race() returns trigger language plpgsql as $$
        begin
          if new.id = '${racing}'::uuid then
            raise exception 'l13: lost to another writer' using errcode = 'check_violation';
          end if;
          return new;
        end $$`),
    );
    await pgx.admin.execute(
      sql.raw(`create trigger l13_race before update on actions for each row
        execute function l13_race()`),
    );
    try {
      const r = await cancelAs("A", ten.A.keys[1]);
      expect(r).toEqual({ cancelled: 2, skipped: [racing], next: null });
    } finally {
      await pgx.admin.execute(sql.raw("drop trigger l13_race on actions"));
      await pgx.admin.execute(sql.raw("drop function l13_race()"));
    }
    // Committed: the two cancels stand after the call's transaction; the racing one is untouched.
    expect(await states(three.map((p) => p.actionId))).toEqual([
      "CANCELLED/NOT_STARTED",
      "PENDING/NOT_STARTED",
      "CANCELLED/NOT_STARTED",
    ]);
  });
});

// REAL POSTGRES, L1-3 (round 5, attacker, low): revoking a stolen key left its open actions, so its
// proposals still held the budget and could still be approved. `cancelOpenActionsOfKey` cancels,
// as a person of the key's org, every action the key proposed that has not started: pending or
// authorized and not yet claimed. Each is a normal cancel (blueprint §4.2): its event, its open
// jobs closed and its hold released, one transaction per action. Under role levyrail_app; two
// tenants, two keys each.
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  cancelOpenActionsOfKey,
  decideApproval,
  proposeGenericAction,
  withOrg,
} from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
const HOUR = 3_600_000;

describePg("L1-3: cancelling what a revoked key has open (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, DelegatedTenant>;
  const registry = createRegistry([httpRequestAdapter]);
  let n = 0;

  /** A pending http.request of tenant k proposed with its key `key`. */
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
  const approve = async (k: K, p: { actionId: string }) => {
    const hash = (
      await queryRows<{ h: string }>(
        pgx.admin,
        sql`select snapshot_hash as h from actions where id = ${p.actionId}::uuid`,
      )
    )[0]?.h;
    return withOrg(app, ten[k].org, (tx) =>
      decideApproval(
        tx,
        { orgId: ten[k].org, userId: ten[k].user },
        p.actionId,
        { decision: "approve", snapshotHash: hash ?? "" },
        new Date(),
      ),
    );
  };
  const states = async (ids: string[]) =>
    (
      await queryRows<{ s: string }>(
        pgx.admin,
        sql`select authorization_status || '/' || execution_status as s from actions
             where id = any(${`{${ids.join(",")}}`}::uuid[]) order by array_position(${`{${ids.join(",")}}`}::uuid[], id)`,
      )
    ).map((r) => r.s);
  const held = async (k: K) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from cost_reservations
             where org_id = ${ten[k].org}::uuid and status = 'RESERVED'`,
      )
    )[0]?.n;
  const cancelEvents = async (ids: string[]) =>
    (
      await queryRows<{ n: number }>(
        pgx.admin,
        sql`select count(*)::int as n from action_events
             where action_id = any(${`{${ids.join(",")}}`}::uuid[]) and to_status = 'CANCELLED'`,
      )
    )[0]?.n;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const)
      ten[k] = await delegatedTenant(pgx, `L13${k}`, 1_000_000_000n);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("cancels the key's pending and approved-not-started actions, releases their holds, and nothing else", async () => {
    // A's key 0 (stolen): two pending, one approved and queued. A's key 1: one pending.
    const stolen = [await propose("A", 0), await propose("A", 0)];
    const queued = await propose("A", 0);
    await approve("A", queued);
    const other = await propose("A", 1);
    // B: a pending action of its own key 0.
    const b = await propose("B", 0);
    const heldA = await held("A");
    const heldB = await held("B");

    const ids = [...stolen.map((p) => p.actionId), queued.actionId];
    const r = await withOrg(app, ten.A.org, (tx) =>
      cancelOpenActionsOfKey(
        tx,
        { orgId: ten.A.org, userId: ten.A.user },
        ten.A.keys[0],
        new Date(),
      ),
    );
    expect(r).toEqual({ cancelled: 3, more: false });
    expect(await states(ids)).toEqual([
      "CANCELLED/NOT_STARTED",
      "CANCELLED/NOT_STARTED",
      "CANCELLED/NOT_STARTED",
    ]);
    expect(await cancelEvents(ids)).toBe(3);
    // The holds of the three went back; key 1's and B's stand.
    expect(await held("A")).toBe((heldA ?? 0) - 3);
    expect(await held("B")).toBe(heldB);
    expect(await states([other.actionId])).toEqual(["PENDING/NOT_STARTED"]);
    expect(await states([b.actionId])).toEqual(["PENDING/NOT_STARTED"]);
    // A second call finds nothing open: it is safe to repeat.
    expect(
      await withOrg(app, ten.A.org, (tx) =>
        cancelOpenActionsOfKey(
          tx,
          { orgId: ten.A.org, userId: ten.A.user },
          ten.A.keys[0],
          new Date(),
        ),
      ),
    ).toEqual({ cancelled: 0, more: false });
  });

  it("another org's key is not reached: B's key named under A's org cancels nothing", async () => {
    const b = await propose("B", 1);
    const r = await withOrg(app, ten.A.org, (tx) =>
      cancelOpenActionsOfKey(
        tx,
        { orgId: ten.A.org, userId: ten.A.user },
        ten.B.keys[1],
        new Date(),
      ),
    );
    expect(r).toEqual({ cancelled: 0, more: false });
    expect(await states([b.actionId])).toEqual(["PENDING/NOT_STARTED"]);
  });

  it("one call cancels at most `limit` actions and says whether more are open", async () => {
    const three = [await propose("B", 0), await propose("B", 0), await propose("B", 0)];
    const first = await withOrg(app, ten.B.org, (tx) =>
      cancelOpenActionsOfKey(
        tx,
        { orgId: ten.B.org, userId: ten.B.user },
        ten.B.keys[0],
        new Date(),
        2,
      ),
    );
    expect(first).toEqual({ cancelled: 2, more: true });
    const rest = await withOrg(app, ten.B.org, (tx) =>
      cancelOpenActionsOfKey(
        tx,
        { orgId: ten.B.org, userId: ten.B.user },
        ten.B.keys[0],
        new Date(),
        2,
      ),
    );
    // The two of `three` left, and the pending one of the first test.
    expect(rest).toEqual({ cancelled: 2, more: false });
    expect(await states(three.map((p) => p.actionId))).toEqual([
      "CANCELLED/NOT_STARTED",
      "CANCELLED/NOT_STARTED",
      "CANCELLED/NOT_STARTED",
    ]);
  });
});

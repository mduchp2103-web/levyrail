// REAL POSTGRES, ADR-005 §19 (the revoke route cancels the key's not-started actions), the two
// lines it asks of `cancelOpenActionsOfKey`:
// (i) an undo copies the key of the action it undoes and has a person as its proposer (ADR-020):
//     it is that person's request, so revoking the key leaves it open, on every call;
// (e) the route sets a short `lock_timeout`: one action whose lock another connection holds is
//     skipped (SQLSTATE 55P03), and the actions after it are cancelled in the same call.
// Under role levyrail_app; two tenants, two keys and two sites (the fixture of the L1-3 test).
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, cancelOpenActionsOfKey, proposeGenericAction, withOrg } from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
const HOUR = 3_600_000;

describePg(
  "ADR-005 §19: the key's cancel leaves a person's undo, and skips a locked action (real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let app: Db;
    const ten = {} as Record<K, DelegatedTenant>;
    const registry = createRegistry([httpRequestAdapter]);
    let n = 0;

    /** A pending, delegated http.request of tenant k proposed with its key `key`. */
    const propose = async (k: K, key: 0 | 1) => {
      const now = new Date();
      const p = await withOrg(app, ten[k].org, (tx) =>
        proposeGenericAction(
          tx,
          { orgId: ten[k].org, agentId: ten[k].agent },
          {
            idempotencyKey: `adr005-19-${String(++n)}`,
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
      return p.actionId;
    };
    /**
     * Turns an action of tenant k into the shape of a person's undo: the person as proposer, the
     * key kept (as `proposeUndo` copies it), the idempotency key in the person's namespace. Made
     * by the superuser with triggers off: only the columns the filter reads change.
     */
    const asPersonsUndo = async (k: K, id: string, undoes: string) => {
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        await c.query("set local session_replication_role = replica");
        await c.query(
          `update actions set proposed_by_user_id = $1::uuid, undoes_action_id = $3::uuid,
           idempotency_key = 'user:' || $1::text || ':' || idempotency_key where id = $2::uuid`,
          [ten[k].user, id, undoes],
        );
        await c.query("commit");
      } catch (e) {
        await c.query("rollback");
        throw e;
      } finally {
        c.release();
      }
    };
    /** One call, as the route makes it: its own `withOrg`, with the route's short lock wait. */
    const cancelAs = (k: K, key: string) =>
      withOrg(app, ten[k].org, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '250ms'`);
        return cancelOpenActionsOfKey(
          tx,
          { orgId: ten[k].org, userId: ten[k].user },
          key,
          new Date(),
        );
      });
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
    beforeAll(async () => {
      pgx = await freshPostgres();
      app = pgx.app;
      for (const k of ["A", "B"] as const)
        ten[k] = await delegatedTenant(pgx, `ADR00519${k}`, 1_000_000_000n);
    });
    afterAll(async () => {
      await pgx.close();
    });

    it("(i) a person's open undo of the key's action survives the first and the second revoke", async () => {
      const agents = [await propose("A", 0), await propose("A", 0)];
      const undo = await propose("A", 0);
      await asPersonsUndo("A", undo, agents[0] ?? "");
      const bUndone = await propose("B", 0);
      const bUndo = await propose("B", 0);
      await asPersonsUndo("B", bUndo, bUndone);
      // A's person reaches nothing of B's key.
      expect(await cancelAs("A", ten.B.keys[0])).toEqual({ cancelled: 0, skipped: [], next: null });
      const first = await cancelAs("A", ten.A.keys[0]);
      expect(first.cancelled).toBe(2);
      expect(first.skipped).toEqual([]);
      const second = await cancelAs("A", ten.A.keys[0]);
      expect(second).toEqual({ cancelled: 0, skipped: [], next: null });
      expect(await states([...agents, undo])).toEqual([
        "CANCELLED/NOT_STARTED",
        "CANCELLED/NOT_STARTED",
        "PENDING/NOT_STARTED",
      ]);
      expect(await states([bUndo])).toEqual(["PENDING/NOT_STARTED"]);
    });

    it("(e) one action locked by another connection is skipped; the ones after it are cancelled in the same call", async () => {
      const three = [await propose("A", 1), await propose("A", 1), await propose("A", 1)];
      const b = await propose("B", 1);
      const locked = three[0] ?? "";
      const holder = await pgx.adminPool.connect();
      let r: Awaited<ReturnType<typeof cancelAs>>;
      try {
        await holder.query("begin");
        await holder.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [locked]);
        r = await cancelAs("A", ten.A.keys[1]);
      } finally {
        await holder.query("rollback");
        holder.release();
      }
      expect(r.skipped).toEqual([locked]);
      expect(r.cancelled).toBe(2);
      expect(r.next).toBeNull();
      expect(await states(three)).toEqual([
        "PENDING/NOT_STARTED",
        "CANCELLED/NOT_STARTED",
        "CANCELLED/NOT_STARTED",
      ]);
      expect(await states([b])).toEqual(["PENDING/NOT_STARTED"]);
    });
  },
);

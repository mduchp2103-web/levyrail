// REAL POSTGRES, R7-C7-2 (round 7, should-fix, on L1-3): the cursor of `cancelOpenActionsOfKey`
// carried `created_at` as a JS Date, in milliseconds, while the column keeps microseconds. The
// batch's last row was then still after the cursor and came back: when that row was skipped (the
// worker claimed it, or it lost a race), a loop with `limit: 1` named the same id for ever and never
// reached the key's later actions. The cursor now carries the exact stamp as text. Under role
// levyrail_app; two tenants, two keys and two sites (the fixture of the L1-3 test, copied).
import { createRegistry, httpRequestAdapter } from "@levyrail/actions-core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, cancelOpenActionsOfKey, proposeGenericAction, withOrg } from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

type K = "A" | "B";
const HOUR = 3_600_000;

describePg("R7-C7-2: the L1-3 cursor moves past a skipped row (real Postgres)", () => {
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
          idempotencyKey: `r7c72-${String(++n)}`,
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
  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const)
      ten[k] = await delegatedTenant(pgx, `R7C72${k}`, 1_000_000_000n);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("with limit 1, a skipped first action does not stop the cursor: every later one is reached, the other org untouched", async () => {
    const three = [await propose("A", 0), await propose("A", 0), await propose("A", 0)];
    const b = await propose("B", 0);
    const racing = three[0]?.actionId ?? "";
    // The created_at values keep microseconds (the column default), as in production.
    const micros = await queryRows<{ us: number }>(
      pgx.admin,
      sql`select (extract(microseconds from created_at)::bigint % 1000)::int as us from actions
           where id = any(${uuids(three.map((p) => p.actionId))}::uuid[])`,
    );
    expect(micros.some((r) => r.us !== 0)).toBe(true);
    // Another writer wins on the oldest one: it is skipped on every call.
    await pgx.admin.execute(
      sql.raw(`create function r7c72_race() returns trigger language plpgsql as $$
        begin
          if new.id = '${racing}'::uuid then
            raise exception 'r7c72: lost to another writer' using errcode = 'check_violation';
          end if;
          return new;
        end $$`),
    );
    await pgx.admin.execute(
      sql.raw(`create trigger r7c72_race before update on actions for each row
        execute function r7c72_race()`),
    );
    const seen: (readonly string[])[] = [];
    let cancelled = 0;
    try {
      let after: NonNullable<Parameters<typeof cancelOpenActionsOfKey>[4]>["after"];
      for (let i = 0; i < 6; i++) {
        const r = await cancelAs("A", ten.A.keys[0], { limit: 1, ...(after ? { after } : {}) });
        seen.push(r.skipped);
        cancelled += r.cancelled;
        if (r.next === null) break;
        after = r.next;
      }
    } finally {
      await pgx.admin.execute(sql.raw("drop trigger r7c72_race on actions"));
      await pgx.admin.execute(sql.raw("drop function r7c72_race()"));
    }
    // Three calls: the racing one skipped once, then the two later ones cancelled.
    expect(seen).toEqual([[racing], [], []]);
    expect(cancelled).toBe(2);
    expect(await states(three.map((p) => p.actionId))).toEqual([
      "PENDING/NOT_STARTED",
      "CANCELLED/NOT_STARTED",
      "CANCELLED/NOT_STARTED",
    ]);
    expect(await states([b.actionId])).toEqual(["PENDING/NOT_STARTED"]);
  });
});

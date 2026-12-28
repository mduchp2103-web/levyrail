// REAL POSTGRES, F16-39 (low): `failure_burst` counted a bad end by when it was recorded. A token
// that expired while the worker was suspended is recorded UNKNOWN only when the worker is back, so
// five such tokens of one key, expired an hour apart, all landed in the same minute and switched
// the key off. A `token_expired` end now counts at its token's `expires_at`. Two tenants, each with
// its own site, agent, user, budget and two keys.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, scanAnomalies, withOrg } from "../src/index.js";
import { type DelegatedTenant, delegatedTenant, startDelegated } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

describePg(
  "F16-39: token expiries caught up after a pause are no failure burst (real Postgres)",
  () => {
    let pgx: FreshPostgres;
    let app: Db;

    beforeAll(async () => {
      pgx = await freshPostgres();
      app = pgx.app;
    });
    afterAll(async () => {
      await pgx.close();
    });

    /** Five delegated actions of `key` whose tokens expired `ago` before now, ended by the job's function. */
    const expiredFive = async (
      t: DelegatedTenant,
      key: string,
      ago: string,
      revokedNow = false,
    ) => {
      for (let i = 0; i < 5; i++) {
        const s = await startDelegated(app, t, key);
        // The token's expiry is in the past, as after a suspension (the guard forbids the update).
        await pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`set local session_replication_role = replica`);
          await tx.execute(
            sql`update execution_tokens set issued_at = now() - ${ago}::interval - interval '5 minutes', expires_at = date_trunc('second', now() - ${ago}::interval) where action_id = ${s.action}::uuid`,
          );
          // A switch turned on during the suspension revokes unredeemed tokens, expired ones too
          // (0052): the end is then recorded as token_revoked.
          if (revokedNow)
            await tx.execute(
              sql`update execution_tokens set revoked_at = now() where action_id = ${s.action}::uuid`,
            );
        });
        const [r] = await withOrg(app, t.org, (tx) =>
          queryRows<{ r: string }>(tx, sql`select expire_execution_token(${s.action}::uuid) as r`),
        );
        expect(r?.r).toBe(revokedNow ? "revoked" : "expired");
      }
    };
    const seen = (t: DelegatedTenant) =>
      queryRows<{ rule: string; api_key_id: string; observed: number }>(
        pgx.admin,
        sql`select rule, api_key_id, observed from anomaly_alerts where org_id = ${t.org}`,
      );
    const keySwitches = (t: DelegatedTenant) =>
      queryRows<{ api_key_id: string; reason: string }>(
        pgx.admin,
        sql`select api_key_id, reason from kill_switches where org_id = ${t.org} and scope = 'api_key'`,
      );

    it("five tokens of one key that expired an hour ago, ended now (expired, or revoked after expiry), give no alert and no switch; five that expired a minute ago still do", async () => {
      const a = await delegatedTenant(pgx, "F1639A", 1_000_000n);
      const b = await delegatedTenant(pgx, "F1639B", 1_000_000n);
      await expiredFive(a, a.keys[0], "1 hour");
      await expiredFive(a, a.keys[1], "1 hour", true);
      await expiredFive(b, b.keys[0], "1 minute");
      await scanAnomalies(app);
      expect(await seen(a)).toEqual([]);
      expect(await keySwitches(a)).toEqual([]);
      expect(await seen(b)).toEqual([
        { rule: "failure_burst", api_key_id: b.keys[0], observed: 5 },
      ]);
      expect(await keySwitches(b)).toEqual([
        { api_key_id: b.keys[0], reason: "anomaly:failure_burst" },
      ]);
    });
  },
);

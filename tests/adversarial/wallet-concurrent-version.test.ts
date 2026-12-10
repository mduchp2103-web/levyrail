import { WalletLimit, WalletLimitList } from "@levyrail/contracts/api";
import { expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.js";
import { delegatedTenant } from "../../packages/db/test/delegated-fixtures.js";
import { describePg, freshPostgres } from "../../packages/db/test/pg.js";
import { auditSessionSecret, personSession } from "./person-session-fixture.js";

describePg("ADR-009a competing writes with the same version", () => {
  it("accepts one of two concurrent replacements and keeps a second tenant's version independent", async () => {
    const pg = await freshPostgres();
    try {
      const a = await delegatedTenant(pg, "Version A", 1_000_000n);
      const b = await delegatedTenant(pg, "Version B", 1_000_000n);
      const a1 = await personSession(pg, a.org);
      const a2 = await personSession(pg, a.org);
      const b1 = await personSession(pg, b.org);
      const app = createApp({ db: pg.app, session: { sessionSecret: auditSessionSecret } });
      const route = "/v1/wallets/limits";
      const put = (p: typeof a1, ifVersion: number | null, daily: string) =>
        Promise.resolve(
          app.request(route, {
            method: "PUT",
            headers: { ...p.headers, "Content-Type": "application/json" },
            body: JSON.stringify({
              network: "eip155:8453",
              asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
              wallet: "0xabcdef0123456789abcdef0123456789abcdef01",
              max_per_payment: null,
              max_per_day: daily,
              max_per_month: null,
              allowed_recipients: [],
              if_version: ifVersion,
            }),
          }),
        );
      const list = async (p: typeof a1) => {
        const r = await app.request(route, { headers: p.headers });
        expect(r.status).toBe(200);
        return WalletLimitList.parse(await r.json()).data;
      };
      for (const [p, amount] of [
        [a1, "1000"],
        [b1, "2000"],
      ] as const) {
        const made = await put(p, null, amount);
        expect(made.status).toBe(201);
        expect(WalletLimit.parse(await made.json())).toMatchObject({
          version: 1,
          max_per_day: amount,
        });
      }

      const competingWrites = async () => {
        const blocker = await pg.adminPool.connect();
        let settled: Promise<unknown> | undefined;
        try {
          await blocker.query("begin");
          const row = await blocker.query(
            "select version from wallet_limits where org_id = $1 for update",
            [a.org],
          );
          expect(row.rowCount).toBe(1);

          const writes = [put(a1, 1, "1011"), put(a2, 1, "1022"), put(b1, 1, "2033")] as const;
          settled = Promise.allSettled(writes);
          // B's write finishes while A's row stays locked. Release A only after both PUTs
          // have reached the database, so one request cannot observe a newer version by chance.
          expect((await writes[2]).status).toBe(200);
          await expect
            .poll(
              async () => {
                const { rows } = await pg.adminPool.query<{ count: number }>(
                  `select count(*)::int from pg_stat_activity
                   where datname = current_database() and state = 'active'
                     and wait_event_type = 'Lock' and query like '%set_wallet_limit(%'`,
                );
                return rows[0]?.count;
              },
              { timeout: 4_000, interval: 25 },
            )
            .toBe(2);
          await blocker.query("commit");
          return await Promise.all([writes[0], writes[1]]);
        } finally {
          try {
            await blocker.query("rollback");
          } finally {
            blocker.release();
            await settled;
          }
        }
      };
      const [first, second] = await competingWrites();
      expect([first.status, second.status].sort()).toEqual([200, 409]);
      const [winner, loser, daily] =
        first.status === 200 ? [first, second, "1011"] : [second, first, "1022"];
      expect(WalletLimit.parse(await winner.json())).toMatchObject({
        version: 2,
        max_per_day: daily,
      });
      expect(await loser.json()).toMatchObject({ code: "version_conflict", retryable: false });
      expect(await list(a1)).toMatchObject([{ version: 2, max_per_day: daily }]);
      expect(await list(b1)).toMatchObject([{ version: 2, max_per_day: "2033" }]);
      const { rows } = await pg.adminPool.query<{ org_id: string; count: number }>(
        `select org_id, count(*)::int from wallet_limit_events
         where org_id in ($1, $2) group by org_id order by org_id`,
        [a.org, b.org],
      );
      expect(rows).toEqual([a.org, b.org].sort().map((org_id) => ({ org_id, count: 2 })));
    } finally {
      await pg.close();
    }
  });
});

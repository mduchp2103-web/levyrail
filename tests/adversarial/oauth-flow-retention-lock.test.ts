import { randomUUID } from "node:crypto";
import { authHousekeeping } from "@levyrail/db";
import { expect, it } from "vitest";
import { hex } from "../../packages/db/test/action-fixtures.js";
import {
  delegatedTenant,
  type DelegatedTenant,
} from "../../packages/db/test/delegated-fixtures.js";
import { describePg, freshPostgres } from "../../packages/db/test/pg.js";

describePg("OAuth flow retention under row contention", () => {
  it("cleans up another org's eligible flow and leaves a locked row and both live flows alone", async () => {
    const pg = await freshPostgres();
    try {
      const a = await delegatedTenant(pg, "Retention A", 1_000_000n);
      const b = await delegatedTenant(pg, "Retention B", 1_000_000n);
      const flow = async (org: DelegatedTenant, offset: string) => {
        const id = randomUUID();
        await pg.adminPool.query(
          `insert into oauth_flows
            (id, purpose, provider, state_hash, ip_hmac, created_at, expires_at, org_id, user_id, session_id)
           select $1, 'slack_install', 'slack', $2, $3, x.t - interval '10 minutes', x.t, $4, $5, $6
           from (select clock_timestamp() + $7::interval as t) x`,
          [id, hex(id), hex(`ip:${id}`), org.org, org.user, randomUUID(), offset],
        );
        return id;
      };
      const aOld = await flow(a, "-24 hours -5 seconds");
      const bOld = await flow(b, "-24 hours -5 seconds");
      const aLive = await flow(a, "5 minutes");
      const bLive = await flow(b, "5 minutes");
      const bInside = await flow(b, "-23 hours -55 minutes");
      const ids = async () => {
        const { rows } = await pg.adminPool.query<{ id: string }>("select id from oauth_flows");
        return rows.map(({ id }) => id).sort();
      };
      const locker = await pg.adminPool.connect();
      try {
        await locker.query("begin");
        await locker.query("select id from oauth_flows where id = $1 for update", [aOld]);
        expect((await authHousekeeping(pg.app)).oauthFlows).toBe(1);
        const left = await ids();
        expect(left).toEqual([aOld, aLive, bLive, bInside].sort());
        expect(left).not.toContain(bOld);
      } finally {
        await locker.query("rollback");
        locker.release();
      }
      expect((await authHousekeeping(pg.app)).oauthFlows).toBe(1);
      expect(await ids()).toEqual([aLive, bLive, bInside].sort());
      expect((await authHousekeeping(pg.app)).oauthFlows).toBe(0);
    } finally {
      await pg.close();
    }
  });
});

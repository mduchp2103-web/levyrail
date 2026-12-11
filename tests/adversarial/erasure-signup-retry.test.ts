import { expect, it } from "vitest";
import { createOrg } from "../../packages/db/test/fixtures.js";
import { describePg, freshPostgres } from "../../packages/db/test/pg.js";
import { personSession } from "./person-session-fixture.js";

describePg("account erasure of the sign-up hierarchy (#1297, #1304)", () => {
  it("redacts the account name and replays the stored erasure result exactly once", async () => {
    const pg = await freshPostgres();
    try {
      const accountA = await createOrg(pg.admin, "erase-alpha's account", "platform");
      const accountB = await createOrg(pg.admin, "keep-bravo's account", "platform");
      const clientA = await createOrg(pg.admin, "Erase alpha workspace", "seller", accountA);
      const clientB = await createOrg(pg.admin, "Keep bravo workspace", "seller", accountB);
      const a = await personSession(pg, clientA);
      const b = await personSession(pg, clientB);
      const names = async () =>
        (
          await pg.adminPool.query<{ id: string; name: string; parent_org_id: string | null }>(
            "select id, name, parent_org_id from organizations where id = any($1::uuid[]) order by id",
            [[accountA, clientA, accountB, clientB]],
          )
        ).rows;
      const before = await names();

      await pg.adminPool.query("select lock_account($1, 'fixture operator', 'fixture erasure')", [
        accountA,
      ]);
      const erase = async () =>
        (
          await pg.adminPool.query<{ class: string; rows: string }>(
            "select class, rows from erase_account($1, 'fixture operator', 'fixture erasure', false)",
            [a.personId],
          )
        ).rows;
      const first = await erase();
      expect(await names()).toEqual(
        before.map((org) =>
          org.id === accountA || org.id === clientA ? { ...org, name: "Erased account" } : org,
        ),
      );
      expect(await erase()).toEqual(first);
      const { rows } = await pg.adminPool.query<{ person_id: string; mentions_email: boolean }>(
        `select r.person_id,
                position(p.email in to_jsonb(r)::text) > 0
                  or position(p.id::text || '@example.test' in to_jsonb(r)::text) > 0
                  as mentions_email
           from erasure_requests r join people p on p.id = r.person_id
          where r.person_id = any($1::uuid[])`,
        [[a.personId, b.personId]],
      );
      expect(rows).toEqual([{ person_id: a.personId, mentions_email: false }]);
    } finally {
      await pg.close();
    }
  });
});

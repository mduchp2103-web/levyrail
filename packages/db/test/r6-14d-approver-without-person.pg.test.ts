// REAL POSTGRES, R6-14d (medium): `find_api_key` and `resolve_session` read a users row with no
// person as `viewer` (0109), but the approval trigger `check_approver_role` (0110) read only
// `users.role`. A key of such a row with role `owner` could approve while the policy and the switch
// answered 403. The trigger now reads the person the same way: no person, no decision. Two
// tenants, each with its own workflow (site).
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, approvals, decideApproval, users, withOrg } from "../src/index.js";
import { T0, type Tenant, action, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { first } from "./pglite.js";

const ROLE_REFUSED = /the approver's role may not decide in this org/;

describePg("R6-14d: a users row with no person cannot approve (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let n = 0;
  /** A pending action of tenant `t`. */
  const pending = async (t: Tenant) => {
    const k = `a${String(++n)}`;
    return withOrg(app, t.org, async (tx) => action(tx, t, await workflow(tx, t, `w${k}`), k, k));
  };
  const approve = (t: Tenant, a: { id: string; snapshotHash: string }, user: string) =>
    withOrg(app, t.org, (tx) =>
      tx
        .insert(approvals)
        .values({
          orgId: t.org,
          actionId: a.id,
          decision: "approve",
          approverUserId: user,
          snapshotHash: a.snapshotHash,
          decidedAt: T0,
        })
        .returning(),
    );
  /** A users row of tenant `t` with no person: role `owner` (the column default). */
  const personless = async (t: Tenant) =>
    first(
      await pgx.admin
        .insert(users)
        .values({ orgId: t.org, displayName: `No person ${String(++n)}` })
        .returning(),
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      // The tenant's own approver has a person (made on the admin connection, as people is).
      const [p] = await queryRows<{ id: string }>(
        pgx.admin,
        sql`insert into people (id, email) values (gen_random_uuid(), ${`r614d-${k.toLowerCase()}@example.com`}) returning id`,
      );
      ten[k] = await tenant(pgx.admin, k, 30, org, p?.id);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("an owner row with no person is refused, by insert and by decideApproval, in each tenant; a person's owner row still decides", async () => {
    for (const k of ["A", "B"] as const) {
      const t = ten[k];
      const ghost = await personless(t);
      const [{ role, person } = { role: "", person: "x" }] = await queryRows<{
        role: string;
        person: string | null;
      }>(pgx.admin, sql`select role, person_id as person from users where id = ${ghost.id}::uuid`);
      expect([role, person]).toEqual(["owner", null]);
      const a = await pending(t);
      await expectDbError(approve(t, a, ghost.id), ROLE_REFUSED);
      await expectDbError(
        withOrg(app, t.org, (tx) =>
          decideApproval(
            tx,
            { orgId: t.org, userId: ghost.id },
            a.id,
            { decision: "approve", snapshotHash: a.snapshotHash },
            T0,
          ),
        ),
        ROLE_REFUSED,
      );
      // The tenant's own person decides the same action, and the role stored is that row's.
      const [row] = await approve(t, a, t.user);
      expect(row?.approverRole).toBe("owner");
    }
  });
});

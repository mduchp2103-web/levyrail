// REAL POSTGRES: attacks on the rule that an approver needs a person (a users row with no person
// reads as `viewer` and decides nothing). The merged case checks the default `owner` row; these
// check the other roles that may decide (`admin`, `approver`), a person who is taken away from a
// row after it was a valid approver, a person of another organization, an approval that is edited
// after it was made, and the same two tenants side by side. Two tenants, each with its own workflow.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, approvals, users, withOrg } from "../src/index.js";
import { T0, type Tenant, action, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { first } from "./pglite.js";

const ROLE_REFUSED = /the approver's role may not decide in this org/;
// Either guard refuses another org's approver: the role check finds no row of this org, or the
// same-tenant check of the reference names it.
const OTHER_ORG =
  /the approver's role may not decide in this org|cross-tenant reference: .* belongs to another organization/;

describePg(
  "an approver needs a person: other roles, a person taken away, another org's row",
  () => {
    let pgx: FreshPostgres;
    let app: Db;
    const ten = {} as Record<"A" | "B", Tenant>;
    const person = {} as Record<"A" | "B", string>;
    let n = 0;
    const pending = async (t: Tenant) => {
      const k = `x${String(++n)}`;
      return withOrg(app, t.org, async (tx) => action(tx, t, await workflow(tx, t, `w${k}`), k, k));
    };
    const approveAs = (t: Tenant, a: { id: string; snapshotHash: string }, user: string) =>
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
    const member = async (t: Tenant, role: string, withPerson: string | null) =>
      first(
        await pgx.admin
          .insert(users)
          .values({
            orgId: t.org,
            displayName: `${role} ${String(++n)}`,
            role,
            ...(withPerson === null ? {} : { personId: withPerson }),
          })
          .returning(),
      );
    const newPerson = async (label: string) => {
      const [p] = await queryRows<{ id: string }>(
        pgx.admin,
        sql`insert into people (id, email) values (gen_random_uuid(), ${`${label}-${String(++n)}@example.com`}) returning id`,
      );
      if (p === undefined) throw new Error("no person");
      return p.id;
    };

    beforeAll(async () => {
      pgx = await freshPostgres();
      app = pgx.app;
      for (const k of ["A", "B"] as const) {
        const org = await createOrg(pgx.admin, k);
        person[k] = await newPerson(`atk-${k.toLowerCase()}`);
        ten[k] = await tenant(pgx.admin, k, 40, org, person[k]);
      }
    });
    afterAll(async () => {
      await pgx.close();
    });

    it("an admin row and an approver row with no person decide nothing, in each tenant; the same rows with a person decide", async () => {
      for (const k of ["A", "B"] as const) {
        const t = ten[k];
        for (const role of ["admin", "approver"]) {
          const ghost = await member(t, role, null);
          await expectDbError(approveAs(t, await pending(t), ghost.id), ROLE_REFUSED);
          const real = await member(t, role, await newPerson(`${role}-${k.toLowerCase()}`));
          const [row] = await approveAs(t, await pending(t), real.id);
          expect(row?.approverRole).toBe(role);
        }
      }
    });

    it("a viewer with a person still decides nothing, and a person cannot be taken away from an approver's row", async () => {
      const t = ten.A;
      const viewer = await member(t, "viewer", await newPerson("viewer"));
      await expectDbError(approveAs(t, await pending(t), viewer.id), ROLE_REFUSED);
      const p = await newPerson("approver-away");
      const mine = await member(t, "approver", p);
      const [ok] = await approveAs(t, await pending(t), mine.id);
      expect(ok?.approverRole).toBe("approver");
      // The person cannot be taken away from the row at all (the row is append-only in that column),
      // so a valid approver cannot be turned into a person-less one by a later write.
      await expectDbError(
        pgx.admin.execute(sql`update users set person_id = null where id = ${mine.id}::uuid`),
        /append-only/i,
      );
      const [again] = await approveAs(t, await pending(t), mine.id);
      expect(again?.approverRole).toBe("approver");
    });

    it("another organization's approver, with a person, decides nothing here, and its own org's action is not decided by this one", async () => {
      const [a, b] = [ten.A, ten.B];
      // B's own approver id used against an action of A, and A's against an action of B.
      await expectDbError(approveAs(a, await pending(a), b.user), OTHER_ORG);
      await expectDbError(approveAs(b, await pending(b), a.user), OTHER_ORG);
      // One person with a user in both orgs: each org reads its own row; a row with no person in B
      // does not borrow the person's standing in A.
      const both = await newPerson("both");
      const inA = await member(a, "approver", both);
      const ghostInB = await member(b, "approver", null);
      const [okA] = await approveAs(a, await pending(a), inA.id);
      expect(okA?.approverRole).toBe("approver");
      await expectDbError(approveAs(b, await pending(b), ghostInB.id), ROLE_REFUSED);
    });

    it("an approval that was made cannot be edited to name a person-less approver or another role", async () => {
      const t = ten.B;
      const real = await member(t, "approver", await newPerson("edit"));
      const ghost = await member(t, "owner", null);
      const [row] = await approveAs(t, await pending(t), real.id);
      if (row === undefined) throw new Error("no approval");
      await expectDbError(
        withOrg(app, t.org, (tx) =>
          tx.execute(
            sql`update approvals set approver_user_id = ${ghost.id}::uuid where id = ${row.id}::uuid`,
          ),
        ),
        /./,
      );
      await expectDbError(
        withOrg(app, t.org, (tx) =>
          tx.execute(sql`update approvals set approver_role = 'owner' where id = ${row.id}::uuid`),
        ),
        /./,
      );
    });
  },
);

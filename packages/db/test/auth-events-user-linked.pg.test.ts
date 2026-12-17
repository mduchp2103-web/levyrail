// REAL POSTGRES: migration 0127, the account event `user_linked` (rule 3; C4's choice (a) on
// #1523). It names its user, of its own org; the runtime roles cannot write it; tenant B never
// reads tenant A's row.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withOrg } from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("auth_events: user_linked (0127, real Postgres)", () => {
  let pgx: FreshPostgres;
  const org = {} as Record<"A" | "B", string>;
  const user = {} as Record<"A" | "B", string>;
  const insert = (o: string, u: string | null) =>
    pgx.admin.execute(
      sql`insert into auth_events (id, org_id, kind, user_id, occurred_at)
          values (${randomUUID()}::uuid, ${o}::uuid, 'user_linked', ${u}::uuid, now())`,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    for (const k of ["A", "B"] as const) {
      org[k] = await createOrg(pgx.admin, k);
      user[k] = await createUser(pgx.admin, org[k]);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the owner records it for a user of the same org; tenant B does not see A's row", async () => {
    await insert(org.A, user.A);
    await insert(org.B, user.B);
    for (const k of ["A", "B"] as const) {
      const rows = await withOrg(pgx.app, org[k], (tx) =>
        queryRows<{ org_id: string; user_id: string }>(
          tx,
          sql`select org_id, user_id from auth_events where kind = 'user_linked'`,
        ),
      );
      expect(rows).toEqual([{ org_id: org[k], user_id: user[k] }]);
    }
  });

  it("it must name its user (auth_events_kind_refs)", async () => {
    await expectDbError(insert(org.A, null), /auth_events_kind_refs/);
  });

  it("the user must be of the event's org", async () => {
    await expectDbError(
      insert(org.A, user.B),
      /cross-tenant reference: user_id belongs to another organization/,
    );
  });

  it("the runtime roles cannot write it", async () => {
    for (const db of [pgx.app, pgx.worker]) {
      await expectDbError(
        withOrg(db, org.A, (tx) =>
          tx.execute(
            sql`insert into auth_events (id, org_id, kind, user_id, occurred_at)
                values (${randomUUID()}::uuid, ${org.A}::uuid, 'user_linked', ${user.A}::uuid, now())`,
          ),
        ),
        /permission denied/,
      );
    }
  });

  it("no runtime role holds INSERT on auth_events (app, worker, auth, ops)", async () => {
    const rows = await queryRows<{ r: string; can: boolean }>(
      pgx.admin,
      sql`select r, has_table_privilege(r, 'auth_events', 'INSERT') as can
            from unnest(array['levyrail_app', 'levyrail_worker', 'levyrail_auth', 'levyrail_ops']) r`,
    );
    expect(rows).toEqual([
      { r: "levyrail_app", can: false },
      { r: "levyrail_worker", can: false },
      { r: "levyrail_auth", can: false },
      { r: "levyrail_ops", can: false },
    ]);
  });

  it("an unknown kind is still refused", async () => {
    await expectDbError(
      pgx.admin.execute(
        sql`insert into auth_events (id, org_id, kind, user_id, occurred_at)
            values (${randomUUID()}::uuid, ${org.A}::uuid, 'user_linked_x', ${user.A}::uuid, now())`,
      ),
      /auth_events_kind_known/,
    );
  });
});

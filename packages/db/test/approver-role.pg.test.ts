// REAL POSTGRES: migration 0110 (ADR-017 slice 1b). The approver's role is checked and stored
// on every approval (§2.6, §2.7), the parent exception is closed (§2.5), and the migration stops
// on a database that still uses it. Two tenants, each with its own workflow (site).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  MIGRATIONS_FOLDER,
  approvals,
  decideApproval,
  users,
  withOrg,
} from "../src/index.js";
import { T0, type Tenant, action, tenant, workflow } from "./action-fixtures.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { first } from "./pglite.js";

const ROLE_REFUSED = /the approver's role may not decide in this org/;

describePg("approvals.approver_role and the role check (0110, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  let n = 0;
  const admin = <T>(q: ReturnType<typeof sql>) => queryRows<T>(pgx.admin, q);
  const setRole = (user: string, role: string) =>
    admin(sql`update users set role = ${role} where id = ${user}::uuid and role <> ${role}`);
  /** A pending action of tenant `t`. */
  const pending = async (t: Tenant) => {
    const k = `a${String(++n)}`;
    return withOrg(app, t.org, async (tx) => action(tx, t, await workflow(tx, t, `w${k}`), k, k));
  };
  /** A raw approval insert as the runtime role, in the action's org. */
  const approve = (
    t: Tenant,
    a: { id: string; snapshotHash: string },
    user: string,
    role?: string,
  ) =>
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
          ...(role === undefined ? {} : { approverRole: role }),
        })
        .returning(),
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const org = await createOrg(pgx.admin, k);
      ten[k] = await withOrg(app, org, (tx) => tenant(tx, k, 30, org));
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("an owner, admin or approver decides and the role is stored, whatever the caller passed", async () => {
    for (const k of ["A", "B"] as const) {
      const t = ten[k];
      for (const role of ["owner", "admin", "approver"]) {
        await setRole(t.user, role);
        // The caller claims `owner`; the stored role is the users row's.
        const [row] = await approve(t, await pending(t), t.user, "owner");
        expect(row?.approverRole).toBe(role);
      }
      await setRole(t.user, "owner");
    }
  });

  it("a viewer cannot insert an approval (42501), also through decideApproval", async () => {
    const t = ten.A;
    await setRole(t.user, "viewer");
    try {
      const a = await pending(t);
      await expectDbError(approve(t, a, t.user), ROLE_REFUSED);
      await expectDbError(
        withOrg(app, t.org, (tx) =>
          decideApproval(
            tx,
            { orgId: t.org, userId: t.user },
            a.id,
            { decision: "approve", snapshotHash: a.snapshotHash },
            T0,
          ),
        ),
        ROLE_REFUSED,
      );
      // The other tenant's approver is untouched.
      const [b] = await approve(ten.B, await pending(ten.B), ten.B.user);
      expect(b?.approverRole).toBe("owner");
    } finally {
      await setRole(t.user, "owner");
    }
  });

  it("a person who is owner in one client and viewer in another can approve only in the first", async () => {
    const [p] = await admin<{ id: string }>(
      sql`insert into people (id, email) values (gen_random_uuid(), ${`two-${String(++n)}@example.com`}) returning id`,
    );
    if (p === undefined) throw new Error("no person");
    const userIn = async (t: Tenant, role: string) =>
      first(
        await pgx.admin
          .insert(users)
          .values({ orgId: t.org, displayName: "Two orgs", personId: p.id, role })
          .returning(),
      ).id;
    const inA = await userIn(ten.A, "owner");
    const inB = await userIn(ten.B, "viewer");
    const [ok] = await approve(ten.A, await pending(ten.A), inA);
    expect(ok?.approverRole).toBe("owner");
    await expectDbError(approve(ten.B, await pending(ten.B), inB), ROLE_REFUSED);
    // Naming the A user in B is a cross-tenant reference, never a role question.
    await expectDbError(
      approve(ten.B, await pending(ten.B), inA),
      /cross-tenant reference: approver_user_id/,
    );
  });

  it("a demotion and a decision at the same time: the decision never commits after the demotion", async () => {
    const t = ten.B;
    await setRole(t.user, "approver");
    // 1. The demotion holds the users row first: the decision waits, then reads `viewer`.
    const a1 = await pending(t);
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("update users set role = 'viewer' where id = $1", [t.user]);
      const decision = approve(t, a1, t.user);
      const settled = decision.then(
        () => "committed",
        (e: unknown) => e,
      );
      await new Promise((r) => setTimeout(r, 300));
      await c.query("commit");
      const got = await settled;
      expect(got).not.toBe("committed");
      const message = got instanceof Error ? `${got.message} ${String(got.cause)}` : String(got);
      expect(message).toMatch(ROLE_REFUSED);
    } finally {
      c.release();
    }
    // 2. The decision holds the row (FOR SHARE) first: the demotion waits for it, and the
    //    approval keeps the role it was decided with.
    await setRole(t.user, "approver");
    const a2 = await pending(t);
    const d = await pgx.adminPool.connect();
    const e = await pgx.adminPool.connect();
    try {
      await d.query("begin");
      await d.query("select set_config('app.org_id', $1, true)", [t.org]);
      await d.query("set local role levyrail_app");
      await d.query(
        `insert into approvals (id, org_id, action_id, decision, approver_user_id, snapshot_hash, decided_at)
         values (gen_random_uuid(), $1, $2, 'approve', $3, $4, $5)`,
        [t.org, a2.id, t.user, a2.snapshotHash, T0],
      );
      let demoted = false;
      const demotion = e
        .query("update users set role = 'viewer' where id = $1", [t.user])
        .then(() => {
          demoted = true;
        });
      await new Promise((r) => setTimeout(r, 300));
      expect(demoted).toBe(false);
      await d.query("commit");
      await demotion;
      expect(demoted).toBe(true);
    } finally {
      d.release();
      e.release();
    }
    const [row] = await admin<{ approver_role: string }>(
      sql`select approver_role from approvals where action_id = ${a2.id}::uuid`,
    );
    expect(row?.approver_role).toBe("approver");
    await setRole(t.user, "owner");
  });

  it("an approval written without the trigger (as rows before 0110) reads approver_role owner", async () => {
    // ADR-017 §5 item 1: the column default is what every earlier row got when 0110 added it.
    const a = await pending(ten.A);
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("alter table approvals disable trigger approvals_tenant_role");
      await c.query(
        `insert into approvals (id, org_id, action_id, decision, approver_user_id, snapshot_hash, decided_at)
         values (gen_random_uuid(), $1, $2, 'approve', $3, $4, $5)`,
        [ten.A.org, a.id, ten.A.user, a.snapshotHash, T0],
      );
      await c.query("rollback");
    } finally {
      c.release();
    }
    const [col] = await admin<{ d: string }>(
      sql`select column_default as d from information_schema.columns
          where table_name = 'approvals' and column_name = 'approver_role'`,
    );
    expect(col?.d).toBe("'owner'::text");
  });

  it("the parent exception is closed for chat_identities.user_id too, in two agencies", async () => {
    for (const tag of ["Agency X", "Agency Y"]) {
      const agency = await createOrg(pgx.admin, tag, "platform");
      const childOrg = await createOrg(pgx.admin, `Client of ${tag}`, "seller", agency);
      const [u] = await admin<{ id: string }>(
        sql`insert into users (id, org_id, display_name) values (gen_random_uuid(), ${agency}::uuid, 'Agency approver') returning id`,
      );
      if (u === undefined) throw new Error("no agency user");
      const word = `${String(++n)}x`;
      await expectDbError(
        admin(
          sql`insert into chat_identities (id, org_id, user_id, provider, external_id, destination, destination_label, state, linked_at)
              values (gen_random_uuid(), ${childOrg}::uuid, ${u.id}::uuid, 'telegram', ${`tg-${word}`}, ${`chat-${word}`}, ${`@${word}`}, 'pending', now())`,
        ),
        /cross-tenant reference: user_id/,
      );
    }
  });

  it("the role check is an allow-list: a role nobody listed is refused", async () => {
    // Every value the column allows is covered above; the check names the deciding roles, so
    // `viewer`, the only other one, is the refusal. The function's text holds no deny-list.
    const [f] = await admin<{ src: string }>(
      sql`select prosrc as src from pg_proc where proname = 'check_approver_role'`,
    );
    expect(f?.src).toMatch(/NOT IN \('owner', 'admin', 'approver'\)/);
    expect(f?.src).not.toMatch(/'viewer'/);
  });

  // Last: it seeds rows that use the closed exception.
  it("the migration stops on a database where a row uses the parent exception (seeded)", async () => {
    const check = readFileSync(join(MIGRATIONS_FOLDER, "0110_approver_role_same_org.sql"), "utf8")
      .split("--> statement-breakpoint")
      .find((s) => s.includes("has a row that names a user of the parent org"));
    if (check === undefined) throw new Error("the check is not in 0110");
    // Today's data: nothing uses it, so the check passes.
    await pgx.admin.execute(sql.raw(check));
    const agency = await createOrg(pgx.admin, "Agency", "platform");
    const childOrg = await createOrg(pgx.admin, "Client 2", "seller", agency);
    const child = await withOrg(app, childOrg, (tx) => tenant(tx, "C", 3, childOrg));
    const [agencyUser] = await admin<{ id: string }>(
      sql`insert into users (id, org_id, display_name) values (gen_random_uuid(), ${agency}::uuid, 'Agency approver') returning id`,
    );
    if (agencyUser === undefined) throw new Error("no agency user");
    const a = await pending(child);
    // Seed, as before 0110: the same-org trigger is off for one insert.
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("alter table approvals disable trigger approvals_same_org");
      await c.query("alter table approvals disable trigger approvals_tenant_role");
      await c.query(
        `insert into approvals (id, org_id, action_id, decision, approver_user_id, snapshot_hash, decided_at)
         values (gen_random_uuid(), $1, $2, 'approve', $3, $4, $5)`,
        [childOrg, a.id, agencyUser.id, a.snapshotHash, T0],
      );
      await c.query("alter table approvals enable trigger approvals_same_org");
      await c.query("alter table approvals enable trigger approvals_tenant_role");
      await c.query("commit");
    } finally {
      c.release();
    }
    await expectDbError(
      pgx.admin.execute(sql.raw(check)),
      /approvals\.approver_user_id has a row that names a user of the parent org/,
    );
  });

  it("the migration also counts a key of an agency user on a client (seeded, separate database)", async () => {
    const other = await freshPostgres();
    try {
      const check = readFileSync(join(MIGRATIONS_FOLDER, "0110_approver_role_same_org.sql"), "utf8")
        .split("--> statement-breakpoint")
        .find((s) => s.includes("has a row that names a user of the parent org"));
      if (check === undefined) throw new Error("the check is not in 0110");
      const agency = await createOrg(other.admin, "Agency", "platform");
      const childOrg = await createOrg(other.admin, "Client", "seller", agency);
      const [u] = await queryRows<{ id: string }>(
        other.admin,
        sql`insert into users (id, org_id, display_name) values (gen_random_uuid(), ${agency}::uuid, 'Agency approver') returning id`,
      );
      if (u === undefined) throw new Error("no agency user");
      const c = new pg.Client({ connectionString: other.adminPool.options.connectionString });
      await c.connect();
      try {
        await c.query("begin");
        await c.query("alter table api_keys disable trigger user");
        await c.query(
          `insert into api_keys (id, org_id, prefix, secret_hash, scopes, user_id)
           values (gen_random_uuid(), $1, 'lr_test_seeded01', $2, '{approvals:decide}', $3)`,
          [childOrg, "0".repeat(64), u.id],
        );
        await c.query("alter table api_keys enable trigger user");
        await c.query("commit");
      } finally {
        await c.end();
      }
      await expectDbError(
        other.admin.execute(sql.raw(check)),
        /api_keys\.user_id has a row that names a user of the parent org/,
      );
    } finally {
      await other.close();
    }
  });
});

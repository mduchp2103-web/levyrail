import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  actionEvents,
  insertPolicyVersion,
  putWalletLimit,
  setKillSwitch,
  withOrg,
} from "../src/index.js";
import {
  T0,
  type Tenant,
  action,
  authorize,
  hex,
  move,
  queue,
  tenant,
  workflow,
} from "./action-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

// ADR-017 §2.6 and §5 item 4 (migration 0111): a policy version, a person's kill switch, a wallet
// limit and a person's exit from UNKNOWN need a user of exactly that org with role owner or admin.
// Two tenants, each with its own site and one user per role.
const REFUSED = /only an owner or admin of this org may do this/;
/** setKillSwitch turns SQLSTATE 42501 into its own `forbidden` error. */
const SWITCH_REFUSED = /not a user of this organization with a role that may set it/;
type Role = "viewer" | "approver" | "admin" | "owner";
type K = "A" | "B";
const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

describePg("owner/admin checks on the admin-only writes (0111, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<K, Tenant & { by: Record<Role, string> }>;
  /** Two UNKNOWN actions per tenant, made before any policy version (the fixture names none). */
  const unknown = {} as Record<K, string[]>;
  let n = 0;

  const policy = (k: K, user: string) =>
    withOrg(app, ten[k].org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: ten[k].org,
        document: { rules: [] },
        documentHash: hex(`doc-${String(++n)}`),
        createdByUserId: user,
      }),
    );
  const killSwitch = (k: K, user: string, state: "on" | "off") =>
    setKillSwitch(app, ten[k].org, {
      userId: user,
      scope: "org",
      apiKeyId: null,
      state,
      reason: "role test",
    });
  const wallet = (k: K, user: string) =>
    putWalletLimit(app, ten[k].org, user, {
      network: BASE,
      asset: USDC,
      wallet: `0x${hex(`w${String(++n)}`).slice(0, 40)}`,
      maxPerPayment: null,
      maxPerDay: 5n,
      maxPerMonth: null,
      allowedRecipients: null,
    });
  const unknownAction = async (k: K) => {
    const t = ten[k];
    const key = `u${String(++n)}`;
    const a = await action(pgx.admin, t, await workflow(pgx.admin, t, key), key);
    await authorize(pgx.admin, t, a);
    await queue(pgx.admin, t, a);
    await move(pgx.admin, t.org, a.id, "execution", "QUEUED", "DISPATCHING");
    await move(pgx.admin, t.org, a.id, "execution", "DISPATCHING", "UNKNOWN");
    return a;
  };
  const resolve = (k: K, actionId: string, user: string) =>
    withOrg(app, ten[k].org, (tx) =>
      tx.insert(actionEvents).values({
        orgId: ten[k].org,
        actionId,
        axis: "execution",
        fromStatus: "UNKNOWN",
        toStatus: "FAILED",
        actorKind: "user",
        actorId: user,
        source: "operator",
        reason: "confirmed_not_written",
        data: { note: "CMS access log: no POST", evidence: { log: "excerpt" } },
        occurredAt: T0,
      }),
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const k of ["A", "B"] as const) {
      const t = await tenant(pgx.admin, k, 12);
      const by = { owner: t.user } as Record<Role, string>;
      for (const role of ["viewer", "approver", "admin"] as const) {
        // As the table owner: the runtime role cannot insert a user with a role (0109).
        const [u] = await queryRows<{ id: string }>(
          pgx.admin,
          sql`insert into users (id, org_id, display_name, role)
              values (gen_random_uuid(), ${t.org}::uuid, ${role}, ${role}) returning id`,
        );
        if (u === undefined) throw new Error("no user");
        by[role] = u.id;
      }
      ten[k] = { ...t, by };
      unknown[k] = [(await unknownAction(k)).id, (await unknownAction(k)).id];
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("a viewer or approver writes no policy version; an admin and an owner do", async () => {
    for (const k of ["A", "B"] as const) {
      for (const role of ["viewer", "approver"] as const)
        await expectDbError(policy(k, ten[k].by[role]), REFUSED);
      for (const role of ["admin", "owner"] as const)
        expect((await policy(k, ten[k].by[role])).createdByUserId).toBe(ten[k].by[role]);
    }
  });

  it("a viewer or approver cannot set the kill switch; an admin can", async () => {
    for (const k of ["A", "B"] as const) {
      for (const role of ["viewer", "approver"] as const)
        await expectDbError(killSwitch(k, ten[k].by[role], "on"), SWITCH_REFUSED);
      expect((await killSwitch(k, ten[k].by.admin, "on"))?.state).toBe("on");
      for (const role of ["viewer", "approver"] as const)
        await expectDbError(killSwitch(k, ten[k].by[role], "off"), SWITCH_REFUSED);
      expect((await killSwitch(k, ten[k].by.admin, "off"))?.state).toBe("off");
    }
  });

  it("a viewer or approver cannot set a wallet limit; an admin can", async () => {
    for (const k of ["A", "B"] as const) {
      for (const role of ["viewer", "approver"] as const)
        await expectDbError(wallet(k, ten[k].by[role]), REFUSED);
      expect((await wallet(k, ten[k].by.admin)).created).toBe(true);
    }
  });

  it("a viewer or approver cannot resolve an UNKNOWN action; an admin can", async () => {
    for (const k of ["A", "B"] as const) {
      const id = unknown[k][0] ?? "";
      for (const role of ["viewer", "approver"] as const)
        await expectDbError(resolve(k, id, ten[k].by[role]), REFUSED);
      await resolve(k, id, ten[k].by.admin);
      const [row] = await queryRows<{ s: string }>(
        pgx.admin,
        sql`select execution_status as s from actions where id = ${id}::uuid`,
      );
      expect(row?.s).toBe("FAILED");
    }
  });

  it("an admin of the other tenant cannot act here", async () => {
    await expectDbError(policy("A", ten.B.by.admin), /cross-tenant reference: created_by_user_id/);
    await expectDbError(killSwitch("A", ten.B.by.admin, "on"), SWITCH_REFUSED);
    await expectDbError(
      wallet("A", ten.B.by.admin),
      /wallet limit: the actor is not a user of the organization of this session/,
    );
    await expectDbError(
      resolve("A", unknown.A[1] ?? "", ten.B.by.admin),
      /execution UNKNOWN → FAILED is not allowed/,
    );
    // As the table owner, so only the role trigger stands between B's admin and A's rows.
    await expectDbError(
      pgx.admin
        .execute(sql`insert into wallet_limit_events (id, org_id, network, asset, wallet, actor_user_id, after)
        values (gen_random_uuid(), ${ten.A.org}::uuid, ${BASE}, ${USDC}, ${USDC}, ${ten.B.by.admin}::uuid, '{}'::jsonb)`),
      REFUSED,
    );
  });

  it("a person settling an UNKNOWN cost hold must be an owner or admin (operator_settle_unknown)", async () => {
    // The trigger runs first on cost_events, so a bare row shows it alone: a viewer or approver
    // is refused before anything else is checked; an admin passes it and fails later, elsewhere.
    const row = async (user: string): Promise<void> => {
      const c = await pgx.adminPool.connect();
      try {
        await c.query("begin");
        for (const t of ["cost_events_same_org", "cost_events_apply", "zz_erasure_guard"])
          await c.query(`alter table cost_events disable trigger ${t}`);
        await c.query(
          `insert into cost_events (id, org_id, operation_id, from_status, to_status, occurred_at,
             actor_kind, actor_user_id)
           values (gen_random_uuid(), $1, gen_random_uuid(), 'PENDING', 'RELEASED', now(), 'user', $2)`,
          [ten.A.org, user],
        );
      } finally {
        await c.query("rollback");
        c.release();
      }
    };
    for (const role of ["viewer", "approver"] as const)
      await expectDbError(row(ten.A.by[role]), REFUSED);
    await expectDbError(row(ten.B.by.admin), REFUSED);
    // An admin passes the trigger; the bare row then fails its foreign key, checked after it.
    await expectDbError(row(ten.A.by.admin), /cost_events_operation_id_model_operations_id_fk/);
  });

  it("a demotion that commits first refuses the write that waited for it", async () => {
    const client = await pgx.adminPool.connect();
    try {
      await client.query("begin");
      await client.query("update users set role = 'viewer' where id = $1", [ten.B.by.admin]);
      const write = policy("B", ten.B.by.admin);
      const outcome = write.then(
        () => "settled" as const,
        () => "settled" as const,
      );
      // The write waits on the users row (FOR SHARE) ...
      for (let waited = 0; ; waited += 25) {
        const [w] = await queryRows<{ n: number }>(
          pgx.admin,
          sql`select count(*)::int as n from pg_locks l join pg_stat_activity a using (pid)
              where l.locktype = 'transactionid' and not l.granted
                and a.datname = current_database()`,
        );
        if ((w?.n ?? 0) > 0) break;
        if (waited >= 10_000) throw new Error("the write never waited on the demoted user's row");
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(await Promise.race([outcome, Promise.resolve("pending" as const)])).toBe("pending");
      await client.query("commit");
      // ... and sees the new role.
      await expectDbError(write, REFUSED);
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }
  });
});

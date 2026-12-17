// REAL POSTGRES: migration 0131, the record of an audit export (ADR-027 §2.7; AC-X4, AC-X9,
// AC-X10). One function writes it, for a person's admin or owner of exactly the session's org;
// no runtime role reads or writes the table; it is append-only; the erasure deletes the org's rows
// and no other org's.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { recordReportExport, withOrg } from "../src/index.js";
import { createOrg, createUser } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const DENIED = /not an admin or owner of the organization of this session/;
const ERASED =
  /content_erased: the content of this organization was erased; report_export_events takes no new row/;
const SHAPE = /a month YYYY-MM and 0 to 50000 rows/;

describePg("report_export_events (0131, real Postgres)", () => {
  let pgx: FreshPostgres;
  const org = {} as Record<"A" | "B", string>;
  const owner = {} as Record<"A" | "B", string>;
  const admin = {} as Record<"A" | "B", string>;
  let agency: string;
  let agencyOwner: string;

  const record = (o: string, userId: string, month = "2026-11", rows = 3) =>
    withOrg(pgx.app, o, (tx) => recordReportExport(tx, { userId, month, rows }));
  const rowsOf = (o: string) =>
    queryRows<{ user_id: string; month: string; rows: number }>(
      pgx.admin,
      sql`select user_id, month, rows from report_export_events where org_id = ${o}::uuid
            order by created_at, id`,
    );

  beforeAll(async () => {
    pgx = await freshPostgres();
    agency = await createOrg(pgx.admin, "agency");
    agencyOwner = await createUser(pgx.admin, agency);
    for (const k of ["A", "B"] as const) {
      org[k] = await createOrg(pgx.admin, k, "seller", k === "A" ? agency : null);
      owner[k] = await createUser(pgx.admin, org[k]);
      admin[k] = await createUser(pgx.admin, org[k], "admin", { role: "admin" });
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("an owner and an admin record their export, in the session's org, at the database's time", async () => {
    const before = new Date();
    const a = await record(org.A, owner.A, "2026-11", 0);
    const b = await record(org.A, admin.A, "2026-10", 50_000);
    const c = await record(org.B, owner.B, "2026-11", 7);
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    expect(a.createdAt.getTime()).toBeGreaterThanOrEqual(before.getTime() - 5_000);
    expect(b.createdAt.getTime()).toBeGreaterThanOrEqual(a.createdAt.getTime());
    expect(await rowsOf(org.A)).toEqual([
      { user_id: owner.A, month: "2026-11", rows: 0 },
      { user_id: admin.A, month: "2026-10", rows: 50_000 },
    ]);
    expect(await rowsOf(org.B)).toEqual([{ user_id: owner.B, month: "2026-11", rows: 7 }]);
    const stamped = await queryRows<{ same: boolean }>(
      pgx.admin,
      sql`select date_trunc('milliseconds', created_at) = ${a.createdAt.toISOString()}::timestamptz as same
            from report_export_events where id = ${a.id}::uuid`,
    );
    expect(stamped).toEqual([{ same: true }]);
  });

  it("a viewer, an approver and a user with no person are refused; nothing is written", async () => {
    const viewer = await createUser(pgx.admin, org.B, "viewer", { role: "viewer" });
    const approver = await createUser(pgx.admin, org.B, "approver", { role: "approver" });
    const noPerson = await createUser(pgx.admin, org.B, "seeded", { role: "owner", person: false });
    const before = await rowsOf(org.B);
    for (const u of [viewer, approver, noPerson]) await expectDbError(record(org.B, u), DENIED);
    expect(await rowsOf(org.B)).toEqual(before);
  });

  it("a user of another org, or of the agency above it, cannot be written as the author", async () => {
    const before = await rowsOf(org.A);
    await expectDbError(record(org.A, owner.B), DENIED);
    await expectDbError(record(org.B, admin.A), DENIED);
    await expectDbError(record(org.A, agencyOwner), DENIED);
    await expectDbError(record(org.A, randomUUID()), DENIED);
    expect(await rowsOf(org.A)).toEqual(before);
  });

  it("no org in the session is refused", async () => {
    await expectDbError(
      pgx.app.execute(sql`select * from record_report_export(${owner.A}::uuid, '2026-11', 1)`),
      DENIED,
    );
  });

  it("a month that is not YYYY-MM, or a count outside 0 to 50 000, is refused", async () => {
    for (const [month, rows] of [
      ["2026-13", 1],
      ["2026-00", 1],
      ["2026-1", 1],
      ["26-11", 1],
      ["2026-11 ", 1],
    ] as const)
      await expectDbError(record(org.A, owner.A, month, rows), SHAPE);
    // The wrapper refuses a count before any query; the function refuses it as well.
    for (const rows of [-1, 50_001, 1.5]) {
      await expect(record(org.A, owner.A, "2026-11", rows)).rejects.toThrow(RangeError);
      if (Number.isInteger(rows))
        await expectDbError(
          withOrg(pgx.app, org.A, (tx) =>
            tx.execute(
              sql`select * from record_report_export(${owner.A}::uuid, '2026-11', ${rows}::integer)`,
            ),
          ),
          SHAPE,
        );
    }
    // And the table's own check, under the function.
    for (const [month, rows] of [
      ["2026-13", 1],
      ["2026-11", 50_001],
    ] as const)
      await expectDbError(
        pgx.admin.execute(
          sql`insert into report_export_events (id, org_id, user_id, month, rows, created_at)
              values (${randomUUID()}::uuid, ${org.A}::uuid, ${owner.A}::uuid, ${month}, ${rows}, now())`,
        ),
        /report_export_events_shape/,
      );
  });

  it("a demotion that commits first refuses the record that waited for it", async () => {
    const before = await rowsOf(org.B);
    const client = await pgx.adminPool.connect();
    try {
      await client.query("begin");
      await client.query("update users set role = 'viewer' where id = $1", [admin.B]);
      const write = record(org.B, admin.B);
      const outcome = write.then(
        () => "settled" as const,
        () => "settled" as const,
      );
      // The record waits on the users row (FOR SHARE) ...
      for (let waited = 0; ; waited += 25) {
        const [w] = await queryRows<{ n: number }>(
          pgx.admin,
          sql`select count(*)::int as n from pg_locks l join pg_stat_activity a using (pid)
              where l.locktype = 'transactionid' and not l.granted
                and a.datname = current_database()`,
        );
        if ((w?.n ?? 0) > 0) break;
        if (waited >= 10_000) throw new Error("the record never waited on the demoted user's row");
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(await Promise.race([outcome, Promise.resolve("pending" as const)])).toBe("pending");
      await client.query("commit");
      // ... and sees the new role.
      await expectDbError(write, DENIED);
      expect(await rowsOf(org.B)).toEqual(before);
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
      await pgx.admin.execute(sql`update users set role = 'admin' where id = ${admin.B}::uuid`);
    }
  });

  it("no runtime role holds a privilege on the table; levyrail_app runs the function", async () => {
    const tables = await queryRows<{ r: string; any: boolean }>(
      pgx.admin,
      sql`select r, has_table_privilege(r, 'report_export_events',
                   'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') as any
            from unnest(array['levyrail_app', 'levyrail_worker', 'levyrail_auth', 'levyrail_ops']) r`,
    );
    expect(tables).toEqual([
      { r: "levyrail_app", any: false },
      { r: "levyrail_worker", any: false },
      { r: "levyrail_auth", any: false },
      { r: "levyrail_ops", any: false },
    ]);
    const fns = await queryRows<{ r: string; run: boolean }>(
      pgx.admin,
      sql`select r, has_function_privilege(r, 'record_report_export(uuid,text,integer)', 'EXECUTE') as run
            from unnest(array['levyrail_app', 'levyrail_worker', 'levyrail_auth', 'levyrail_ops']) r`,
    );
    // levyrail_worker is a member of levyrail_app with INHERIT (0107), as for every app function.
    expect(fns).toEqual([
      { r: "levyrail_app", run: true },
      { r: "levyrail_worker", run: true },
      { r: "levyrail_auth", run: false },
      { r: "levyrail_ops", run: false },
    ]);
    const pub = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from information_schema.routine_privileges
            where routine_name = 'record_report_export' and grantee = 'PUBLIC'`,
    );
    expect(pub).toEqual([{ n: 0 }]);
    await expectDbError(
      withOrg(pgx.app, org.A, (tx) => tx.execute(sql`select count(*) from report_export_events`)),
      /permission denied/,
    );
  });

  it("row-level security is on with no policy, so even a stray grant shows no row", async () => {
    const rls = await queryRows<{ on: boolean; policies: number }>(
      pgx.admin,
      sql`select c.relrowsecurity as on,
                 (select count(*)::int from pg_policies p where p.tablename = 'report_export_events') as policies
            from pg_class c where c.oid = 'public.report_export_events'::regclass`,
    );
    expect(rls).toEqual([{ on: true, policies: 0 }]);
    expect((await rowsOf(org.A)).length).toBeGreaterThan(0);
    const p = await pgx.adminPool.connect();
    try {
      await p.query("begin");
      await p.query("create role report_export_reader");
      await p.query("grant select on report_export_events to report_export_reader");
      await p.query("set local role report_export_reader");
      await p.query("select set_config('app.org_id', $1, true)", [org.A]);
      const seen = await p.query<{ n: number }>(
        "select count(*)::int as n from report_export_events",
      );
      expect(seen.rows).toEqual([{ n: 0 }]);
    } finally {
      await p.query("rollback");
      p.release();
    }
  });

  it("only the function writes it, and it refuses update, delete and truncate", async () => {
    await record(org.A, owner.A);
    // The owner's own insert: the time is the database's, never the writer's.
    const id = randomUUID();
    await pgx.admin.execute(
      sql`insert into report_export_events (id, org_id, user_id, month, rows, created_at)
          values (${id}::uuid, ${org.A}::uuid, ${owner.A}::uuid, '2026-11', 1, '2000-01-01T00:00:00Z')`,
    );
    const stamped = await queryRows<{ recent: boolean }>(
      pgx.admin,
      sql`select created_at > now() - interval '1 minute' as recent
            from report_export_events where id = ${id}::uuid`,
    );
    expect(stamped).toEqual([{ recent: true }]);
    // The same-tenant check of the table, under the function's: another org's user is refused.
    await expectDbError(
      pgx.admin.execute(
        sql`insert into report_export_events (id, org_id, user_id, month, rows, created_at)
            values (${randomUUID()}::uuid, ${org.A}::uuid, ${owner.B}::uuid, '2026-11', 1, now())`,
      ),
      /cross-tenant reference: user_id belongs to another organization/,
    );
    // Even with a grant (none exists), the writer guard refuses anyone but the table's owner.
    const p = await pgx.adminPool.connect();
    try {
      await p.query("begin");
      await p.query("create role report_export_probe");
      await p.query("grant insert on report_export_events to report_export_probe");
      await p.query("set local role report_export_probe");
      await expectDbError(
        p.query(
          `insert into report_export_events (id, org_id, user_id, month, rows, created_at)
           values (gen_random_uuid(), $1, $2, '2026-11', 1, now())`,
          [org.A, owner.A],
        ),
        /recorded by record_report_export only/,
      );
    } finally {
      await p.query("rollback");
      p.release();
    }
    for (const stmt of [
      sql`update report_export_events set rows = rows + 1 where org_id = ${org.A}::uuid`,
      sql`delete from report_export_events where org_id = ${org.A}::uuid`,
      sql`truncate report_export_events`,
    ])
      await expectDbError(pgx.admin.execute(stmt), /append-only/);
    // The erasure switch alone does not open the delete: the org must be erased.
    const c = await pgx.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('levyrail.erasure', 'on', true)");
      await expectDbError(
        c.query("delete from report_export_events where org_id = $1", [org.A]),
        /append-only/,
      );
    } finally {
      await c.query("rollback");
      c.release();
    }
  });

  it("erasure deletes the org's rows and no other org's; the org cannot record again", async () => {
    // An org of one person, as the erasure of an account asks.
    const e = await createOrg(pgx.admin, "erased");
    const eOwner = await createUser(pgx.admin, e);
    await record(e, eOwner, "2026-10");
    await record(e, eOwner, "2026-11");
    const bBefore = await rowsOf(org.B);
    const aBefore = await rowsOf(org.A);
    expect(bBefore.length).toBeGreaterThan(0);
    const person = await queryRows<{ person_id: string }>(
      pgx.admin,
      sql`select person_id from users where id = ${eOwner}::uuid`,
    );
    await pgx.admin.execute(
      sql`select lock_account(${e}::uuid, 'operator one', 'erasure request')`,
    );
    const out = await queryRows<{ class: string; rows: string }>(
      pgx.admin,
      sql`select class, rows from erase_account(${person[0]?.person_id}::uuid, 'operator one', 'request', false)`,
    );
    const counts = Object.fromEntries(out.map((x) => [x.class, Number(x.rows)]));
    expect(counts.report_export_events_deleted).toBe(2);
    expect(await rowsOf(e)).toEqual([]);
    expect(await rowsOf(org.B)).toEqual(bBefore);
    expect(await rowsOf(org.A)).toEqual(aBefore);
    await expectDbError(record(e, eOwner), ERASED);
    // The erasure guard of the table, under the function's: even the owner cannot write it.
    await expectDbError(
      pgx.admin.execute(
        sql`insert into report_export_events (id, org_id, user_id, month, rows, created_at)
            values (${randomUUID()}::uuid, ${e}::uuid, ${eOwner}::uuid, '2026-11', 1, now())`,
      ),
      ERASED,
    );
  });
});

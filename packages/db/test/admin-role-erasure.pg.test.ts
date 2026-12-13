import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, insertPolicyVersion, withOrg } from "../src/index.js";
import { type Tenant, hex, tenant } from "./action-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

// As approver-role-erasure.pg.test.ts, for check_admin_actor (0111): it takes the acting user's
// row FOR SHARE, and every table it guards is erasure-guarded after it (here policies). The
// trigger takes the gate first, so the write waits for the erasure instead of deadlocking.
describePg("an admin-only write and a concurrent erasure (0111, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  const write = (t: Tenant, k: string) =>
    withOrg(app, t.org, (tx) =>
      insertPolicyVersion(tx, {
        orgId: t.org,
        document: { rules: [] },
        documentHash: hex(k),
        createdByUserId: t.user,
      }),
    );

  /** Waits until a backend other than `pid` is waiting on a lock in this database. */
  const lockWaitBesides = async (pid: number | undefined) => {
    for (let i = 0; i < 250; i++) {
      const r = await pgx.adminPool.query<{ n: number }>(
        `select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock' and pid <> $1`,
        [pid],
      );
      if ((r.rows[0]?.n ?? 0) > 0) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("the write never waited on a lock");
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    ten.A = await tenant(pgx.admin, "A", 4);
    ten.B = await tenant(pgx.admin, "B", 4);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("a policy version waits for the erasure; no deadlock; B writes meanwhile", async () => {
    const e = await pgx.adminPool.connect();
    try {
      await e.query("begin");
      const erasurePid = (await e.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]
        ?.pid;
      await e.query("set local deadlock_timeout = '100ms'");
      await e.query("select erasure_lock($1::uuid)", [ten.A.org]);
      await e.query(
        `with p as (insert into people (id, email) values (gen_random_uuid(), 'gone-' || $1 || '@example.test') returning id),
              r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                    select gen_random_uuid(), p.id, array[$1]::uuid[], $2, 'op', 'asked', '{}'::jsonb from p returning id)
         insert into org_content_erasures (org_id, erased_at, erasure_request_id)
         select $1::uuid, now(), r.id from r`,
        [ten.A.org, "ef".repeat(32)],
      );
      const decision = write(ten.A, "a1").then(
        () => "committed",
        (err: unknown) => {
          const m: string[] = [];
          for (let x: unknown = err; x instanceof Error; x = x.cause) m.push(x.message);
          return m.join(" <- ");
        },
      );
      // Until the write is blocked at A's gate (a lock wait), not a guess of time: only then is
      // the users row already held when the redact runs, if the trigger takes it first.
      await lockWaitBesides(erasurePid);
      // B is not behind A's gate.
      await write(ten.B, "b1");
      // The erasure rewrites A's users rows, the approver's among them.
      await e.query("select count(*) from erasure_redact($1::uuid)", [ten.A.org]);
      await e.query("commit");
      // The erasure committed; the write, held at the gate until then, is refused cleanly by the
      // policies guard (refuse mode, 0065), not by a deadlock.
      const got = await decision;
      expect(got).not.toMatch(/deadlock/);
      expect(got).toMatch(/content_erased: the content of this organization was erased; policies/);
      const [row] = await queryRows<{ n: string }>(
        pgx.admin,
        sql`select count(*) as n from org_content_erasures where org_id = ${ten.A.org}::uuid`,
      );
      expect(row?.n).toBe("1");
    } finally {
      e.release();
    }
  });
});

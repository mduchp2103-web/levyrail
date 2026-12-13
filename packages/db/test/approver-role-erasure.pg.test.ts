import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { type Tenant, action, authorize, tenant, workflow } from "./action-fixtures.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";

// C4 S1 on #1324 (7666427110): the approver's users row is taken FOR SHARE by the role trigger
// (0110), and erasure takes the org's gate first, then updates that row (erasure_redact). A
// decision that took the row and then passed the gate on a later write (its action_events row is
// erasure-guarded) could deadlock with it. The trigger takes the gate first (ADR-017a: the erasure
// gate is always the first lock), so the decision waits for the erasure and runs after it.
// Two tenants with their own sites: B's decision is not held up by A's erasure.
describePg("an approval and a concurrent erasure (0110, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const ten = {} as Record<"A" | "B", Tenant>;
  const pending = (t: Tenant, k: string) =>
    withOrg(app, t.org, async (tx) => action(tx, t, await workflow(tx, t, `w${k}`), k, k));
  const decide = (t: Tenant, a: { id: string; snapshotHash: string }) =>
    withOrg(app, t.org, (tx) => authorize(tx, t, a));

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

  it("the decision waits for the erasure and runs after it; no deadlock; B decides meanwhile", async () => {
    const a = await pending(ten.A, "a1");
    const b = await pending(ten.B, "b1");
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
      const decision = decide(ten.A, a).then(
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
      await decide(ten.B, b);
      // The erasure rewrites A's users rows, the approver's among them.
      await e.query("select count(*) from erasure_redact($1::uuid)", [ten.A.org]);
      await e.query("commit");
      // The erasure committed; the decision, held at the gate until then, ran after it (its
      // guarded rows are tombstoned for an erased org, 0065) instead of deadlocking.
      expect(await decision).toBe("committed");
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

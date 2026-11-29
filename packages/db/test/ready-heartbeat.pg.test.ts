// REAL POSTGRES: migration 0025 (issue #192, LEV-005 §1.4/§1.6). No tenant data is involved:
// worker_heartbeats and the migration journal have no org_id, so the two-tenant rule (hard rule
// 16) does not apply here. What is tested instead is that the runtime role reaches them only
// through the three functions, with or without an org in the session.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type Db,
  latestWorkerHeartbeat,
  schemaVersion,
  withOrg,
  workerHeartbeat,
} from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

describePg("schema version and worker heartbeat (0025, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const SHA = "0123456789abcdef0123456789abcdef01234567";

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("the runtime role reads the newest migration through the function and nothing else", async () => {
    const [newest] = await queryRows<{ hash: string; created_at: string }>(
      pgx.admin,
      sql`select hash, created_at from drizzle.__drizzle_migrations order by created_at desc, id desc limit 1`,
    );
    const seen = await schemaVersion(app);
    expect(seen).toEqual({ hash: newest?.hash, createdAt: BigInt(newest?.created_at ?? 0) });
    expect(seen?.hash).toMatch(/^[0-9a-f]{64}$/);
    // The same answer inside a tenant session.
    const org = await createOrg(pgx.admin, "A");
    expect(await withOrg(app, org, (tx) => schemaVersion(tx))).toEqual(seen);
    await expectDbError(
      app.execute(sql`select hash from drizzle.__drizzle_migrations`),
      /permission denied/,
    );
    await expectDbError(
      app.execute(sql`delete from drizzle.__drizzle_migrations`),
      /permission denied/,
    );
  });

  it("the runtime role cannot run DDL", async () => {
    for (const ddl of [
      sql`create table public.x_runtime_ddl (id int)`,
      sql`create table drizzle.x_runtime_ddl (id int)`,
      sql`alter table worker_heartbeats add column x int`,
      sql`alter table actions add column x int`,
      sql`drop table worker_heartbeats`,
      sql`drop function levyrail_schema_version()`,
      sql`create or replace function levyrail_schema_version() returns table(hash text, created_at bigint) language sql as 'select ''x''::text, 0::bigint'`,
    ])
      await expectDbError(app.execute(ddl), /permission denied|must be owner/);
  });

  it("a heartbeat is one row per worker, stamped by the database, newest first", async () => {
    expect(await latestWorkerHeartbeat(app)).toBeNull();
    await workerHeartbeat(app, "worker-1", "dev");
    const first = await latestWorkerHeartbeat(app);
    expect(first).toMatchObject({ workerId: "worker-1", releaseSha: "dev" });
    await workerHeartbeat(app, "worker-2", SHA);
    await workerHeartbeat(app, "worker-1", SHA.slice(0, 7));
    const latest = await latestWorkerHeartbeat(app);
    expect(latest).toMatchObject({ workerId: "worker-1", releaseSha: SHA.slice(0, 7) });
    expect(latest?.seenAt.getTime()).toBeGreaterThanOrEqual(first?.seenAt.getTime() ?? Infinity);
    const all = await queryRows<{ worker_id: string }>(
      pgx.admin,
      sql`select worker_id from worker_heartbeats order by worker_id`,
    );
    expect(all.map((r) => r.worker_id)).toEqual(["worker-1", "worker-2"]);
  });

  it("a malformed worker id or release is refused", async () => {
    for (const [id, sha] of [
      ["", "dev"],
      [" w", "dev"],
      ["w".repeat(129), "dev"],
      ["w", ""],
      ["w", "DEV"],
      ["w", "abc123"],
      ["w", "g".repeat(7)],
      ["w", "a".repeat(41)],
      ["w", `${SHA}\n`],
    ] as const)
      await expectDbError(workerHeartbeat(app, id, sha), /worker_heartbeats_.*_format/);
  });

  it("the runtime role has no direct access to the table", async () => {
    for (const q of [
      sql`select * from worker_heartbeats`,
      sql`insert into worker_heartbeats (worker_id, release_sha, seen_at) values ('x', 'dev', now())`,
      sql`update worker_heartbeats set seen_at = now() + interval '1 day'`,
      sql`delete from worker_heartbeats`,
    ])
      await expectDbError(app.execute(q), /permission denied/);
  });

  it("a temporary object named like the table cannot redirect the functions or run code as their owner", async () => {
    // The runtime role may create temporary objects, and pg_temp is searched first unless the
    // function's search_path lists it (independent review of 0025). One connection throughout:
    // temporary objects belong to the session.
    await workerHeartbeat(app, "real-worker", "dev");
    const owner = (await queryRows<{ u: string }>(pgx.admin, sql`select current_user as u`))[0]?.u;
    const shadows = [
      sql`create temp table worker_heartbeats (worker_id text primary key, release_sha text, seen_at timestamptz)`,
      sql`create temp view worker_heartbeats as
            select pg_temp.who() as worker_id, 'dev'::text as release_sha, now() + interval '1 year' as seen_at`,
    ];
    for (const shadow of shadows) {
      const seen = await app.transaction(async (tx) => {
        await tx.execute(sql`create temp table who_ran (who text) on commit drop`);
        await tx.execute(
          sql`create function pg_temp.who() returns text language plpgsql as
              $f$ begin insert into who_ran values (current_user); return 'forged'; end $f$`,
        );
        await tx.execute(
          sql`create function pg_temp.who_trg() returns trigger language plpgsql as
              $f$ begin insert into who_ran values (current_user); return new; end $f$`,
        );
        await tx.execute(shadow);
        if (shadow === shadows[0]) {
          await tx.execute(
            sql`create trigger t before insert on pg_temp.worker_heartbeats
                for each row execute function pg_temp.who_trg()`,
          );
          await tx.execute(
            sql`insert into pg_temp.worker_heartbeats values ('forged', 'not checked', now() + interval '1 year')`,
          );
          await tx.execute(sql`delete from who_ran`);
        }
        await workerHeartbeat(tx, "real-worker", "dev");
        const latest = await latestWorkerHeartbeat(tx);
        const ran = await queryRows<{ who: string }>(tx, sql`select who from who_ran`);
        await tx.execute(sql`drop function pg_temp.who() cascade`);
        await tx.execute(sql`drop function pg_temp.who_trg() cascade`);
        await tx.execute(sql`drop table if exists pg_temp.worker_heartbeats`);
        return { latest, ran: ran.map((r) => r.who) };
      });
      expect(seen.latest?.workerId).toBe("real-worker");
      expect(seen.latest?.seenAt.getTime()).toBeLessThan(Date.now() + 3_600_000);
      // Nothing of the caller's ran inside the functions, least of all as the owner.
      expect(seen.ran).not.toContain(owner);
      expect(seen.ran).toEqual([]);
    }
  });

  it("only levyrail_app may execute the three functions; every one pins pg_temp last", async () => {
    const fns = await queryRows<{ name: string; config: string[] | null; grantees: string[] }>(
      pgx.admin,
      sql`select p.proname as name, p.proconfig::text[] as config,
                 array(select coalesce(r.rolname, 'PUBLIC') from aclexplode(p.proacl) a
                       left join pg_roles r on r.oid = a.grantee
                       where a.privilege_type = 'EXECUTE' and a.grantee <> p.proowner order by 1)::text[] as grantees
          from pg_proc p
          where p.proname in ('levyrail_schema_version', 'worker_heartbeat', 'latest_worker_heartbeat')
          order by 1`,
    );
    expect(fns.map((f) => f.name)).toEqual([
      "latest_worker_heartbeat",
      "levyrail_schema_version",
      "worker_heartbeat",
    ]);
    for (const f of fns) {
      expect(f.grantees).toEqual(["levyrail_app"]);
      expect((f.config ?? []).join(";")).toMatch(/search_path=pg_catalog(, public)?, pg_temp$/);
    }
  });

  it("rows not seen for 7 days are removed by the next heartbeat", async () => {
    await pgx.admin.execute(
      sql`insert into worker_heartbeats (worker_id, release_sha, seen_at)
          values ('old', 'dev', now() - interval '8 days'), ('recent', 'dev', now() - interval '6 days')`,
    );
    await workerHeartbeat(app, "pruner", "dev");
    const kept = (
      await queryRows<{ worker_id: string }>(
        pgx.admin,
        sql`select worker_id from worker_heartbeats`,
      )
    ).map((r) => r.worker_id);
    expect(kept).toContain("recent");
    expect(kept).toContain("pruner");
    expect(kept).not.toContain("old");
  });

  it("the age comes from the database clock", async () => {
    await workerHeartbeat(app, "aged", "dev");
    const latest = await latestWorkerHeartbeat(app);
    expect(latest?.workerId).toBe("aged");
    expect(latest?.ageMs).toBeGreaterThanOrEqual(0);
    expect(latest?.ageMs).toBeLessThan(60_000);
  });
});

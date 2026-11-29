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

  it("rows not seen for 7 days are removed by the next heartbeat", async () => {
    await pgx.admin.execute(
      sql`insert into worker_heartbeats (worker_id, release_sha, seen_at)
          values ('old', 'dev', now() - interval '8 days'), ('recent', 'dev', now() - interval '6 days')`,
    );
    await workerHeartbeat(app, "worker-1", "dev");
    const all = await queryRows<{ worker_id: string }>(
      pgx.admin,
      sql`select worker_id from worker_heartbeats order by worker_id`,
    );
    expect(all.map((r) => r.worker_id)).toEqual(["recent", "worker-1", "worker-2"]);
  });
});

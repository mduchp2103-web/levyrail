// C4 adversarial cases for migration 0025 (LEV-005 §1.6, PR #211): the worker heartbeat and the
// schema version for /ready. The runtime role (levyrail_app) reaches them only through the three
// SECURITY DEFINER functions, and nothing it creates in its own session can change what they read
// or write. No tenant data (no org_id); real PostgreSQL 17.
import { readFileSync } from "node:fs";
import { latestWorkerHeartbeat, schemaVersion, workerHeartbeat } from "@levyrail/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { describePg } from "../adversarial/fixture.js";
import { type FreshPostgres, freshPostgres } from "../../packages/db/test/pg.js";

/** SQLSTATE of a statement run as levyrail_app inside one transaction, or "ok". */
async function asApp(pg: FreshPostgres, statements: string[]): Promise<string> {
  const c = await pg.adminPool.connect();
  try {
    await c.query("begin");
    await c.query("set local role levyrail_app");
    for (const s of statements) await c.query(s);
    await c.query("rollback");
    return "ok";
  } catch (e) {
    await c.query("rollback").catch(() => undefined);
    return (e as { code?: string }).code ?? "?";
  } finally {
    c.release();
  }
}

describePg("worker heartbeat and schema version (0025)", () => {
  let pg: FreshPostgres;
  beforeAll(async () => {
    pg = await freshPostgres();
  });
  afterAll(async () => {
    await pg.close();
  });

  it("the runtime role cannot touch the table or the migration log directly", async () => {
    for (const s of [
      "select * from public.worker_heartbeats",
      "insert into public.worker_heartbeats values ('w', 'dev', now())",
      "update public.worker_heartbeats set seen_at = now()",
      "delete from public.worker_heartbeats",
      "truncate public.worker_heartbeats",
      "select * from drizzle.__drizzle_migrations",
    ])
      expect([s, await asApp(pg, [s])]).toEqual([s, "42501"]);
  });

  it("a temporary table or view named worker_heartbeats cannot fake a fresh heartbeat or catch the write", async () => {
    await workerHeartbeat(pg.app, "real-worker", "dev");
    for (const shadow of [
      "create temp table worker_heartbeats (worker_id text, release_sha text, seen_at timestamptz)",
      "create temp view worker_heartbeats as select 'fake'::text worker_id, 'dev'::text release_sha, now() + interval '1 day' seen_at",
    ]) {
      const c = await pg.adminPool.connect();
      try {
        await c.query("begin");
        await c.query("set local role levyrail_app");
        await c.query(shadow);
        if (shadow.includes("table"))
          await c.query(
            "insert into worker_heartbeats values ('fake', 'dev', now() + interval '1 day')",
          );
        await c.query("select worker_heartbeat('written-under-shadow', 'dev')");
        const r = await c.query<{ worker_id: string }>(
          "select worker_id from latest_worker_heartbeat()",
        );
        expect(r.rows.map((x) => x.worker_id)).toEqual(["written-under-shadow"]);
        await c.query("rollback");
      } finally {
        c.release();
      }
    }
    const rows = await pg.adminPool.query<{ worker_id: string }>(
      "select worker_id from public.worker_heartbeats order by worker_id",
    );
    expect(rows.rows.map((x) => x.worker_id)).toEqual(["real-worker"]);
  });

  it("the caller cannot choose the time: an old clock in the session does not age or rejuvenate a heartbeat", async () => {
    const c = await pg.adminPool.connect();
    try {
      await c.query("begin");
      await c.query("set local role levyrail_app");
      await c.query("set local timezone = 'Pacific/Kiritimati'");
      await c.query("select worker_heartbeat('tz-worker', 'abc1234')");
      const r = await c.query<{ age_ms: string }>("select age_ms from latest_worker_heartbeat()");
      expect(Number(r.rows[0]?.age_ms)).toBeLessThan(5_000);
      expect(Number(r.rows[0]?.age_ms)).toBeGreaterThanOrEqual(0);
      await c.query("rollback");
    } finally {
      c.release();
    }
  });

  it("malformed worker ids and release shas are refused; a valid beat is read back through the app role", async () => {
    for (const [id, sha] of [
      ["", "dev"],
      ["a b", "dev"],
      ["x".repeat(129), "dev"],
      ["w", "DEV"],
      ["w", "abc"],
      ["w", "g".repeat(40)],
    ])
      expect(await asApp(pg, [`select worker_heartbeat('${id}', '${sha}')`])).toBe("23514");
    await workerHeartbeat(pg.app, "w-1.example:1", "0123456789abcdef0123456789abcdef01234567");
    const latest = await latestWorkerHeartbeat(pg.app);
    expect(latest?.workerId).toBe("w-1.example:1");
  });

  it("schema version is the build's last migration, read through the app role only", async () => {
    const journal = JSON.parse(
      readFileSync(
        new URL("../../packages/db/drizzle/meta/_journal.json", import.meta.url),
        "utf8",
      ),
    ) as { entries: { when: number }[] };
    const last = journal.entries.at(-1);
    const v = await schemaVersion(pg.app);
    expect(v?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(v?.createdAt).toBe(BigInt(last?.when ?? -1));
  });
});

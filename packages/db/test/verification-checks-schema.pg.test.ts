// REAL POSTGRES: the reads and the job queue of a verification, migration 0152 (ADR-032 §3.9).
// Two tenants (A, B), each with its own site, agent, user, keys and Notion account. Rows are
// written as the owner, as the verification functions will be; the tenant role only reads checks.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const H = "a".repeat(64);

describePg("verification_checks and verification_jobs (0152, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let n = 0;

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
  });
  afterAll(async () => {
    await pgx.close();
  });

  const pair = async (): Promise<[DelegatedTenant, DelegatedTenant]> => {
    const k = String(++n);
    return [
      await delegatedTenant(pgx, `VcA${k}`, 1_000_000n),
      await delegatedTenant(pgx, `VcB${k}`, 1_000_000n),
    ];
  };
  /** A new verification of `t` by its agent's first key, as the owner writes it. */
  const verification = async (t: DelegatedTenant): Promise<string> => {
    const id = randomUUID();
    await queryRows(
      pgx.admin,
      sql`insert into verifications (id, org_id, agent_id, api_key_id, type, provider, since, tier,
            wait, idempotency_key, request_sha256, expected_sha256, payload, state, created_at)
          values (${id}::uuid, ${t.org}::uuid, ${t.agent}::uuid, ${t.keys[0]}::uuid, 'notion.create_page',
            'notion', '2026-12-23T09:00:00Z', 'lite', 'sync', ${`k-${id}`}, ${H}, ${H},
            '{"title":"Launch notes"}', 'reading', now())`,
    );
    return id;
  };
  const job = async (t: DelegatedTenant, v: string, claims = 0): Promise<string> => {
    const [r] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into verification_jobs (id, org_id, verification_id, run_after, claims, created_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${v}::uuid, now(), ${claims}, '2000-01-01Z') returning id`,
    );
    return r?.id ?? "";
  };
  const read = (t: DelegatedTenant, v: string, j: string, evidence = '{"title_sha256":"x"}') =>
    queryRows<{ id: string; recorded_at: string }>(
      pgx.admin,
      sql`insert into verification_checks (id, org_id, verification_id, job_id, "check", result, code,
            evidence, checked_at, recorded_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${v}::uuid, ${j}::uuid, 'connector_read', 'pass',
            null, ${evidence}::jsonb, now(), '2000-01-01Z') returning id, recorded_at`,
    );

  it("each org reads only its own checks; no tenant role reads or writes the queue", async () => {
    const [a, b] = await pair();
    const ids: Record<string, string> = {};
    for (const t of [a, b]) {
      const v = await verification(t);
      const [c] = await read(t, v, await job(t, v));
      ids[t.org] = c?.id ?? "";
    }
    for (const [t, u] of [
      [a, b],
      [b, a],
    ] as const) {
      const seen = await withOrg(app, t.org, (tx) =>
        queryRows<{ id: string }>(tx, sql`select id from verification_checks`),
      );
      expect(seen.map((r) => r.id)).toEqual([ids[t.org]]);
      expect(seen.map((r) => r.id)).not.toContain(ids[u.org]);
      await expectDbError(
        withOrg(app, t.org, (tx) => tx.execute(sql`select 1 from verification_jobs`)),
        /permission denied/,
      );
      await expectDbError(
        withOrg(app, t.org, (tx) =>
          tx.execute(sql`delete from verification_checks where org_id = ${t.org}::uuid`),
        ),
        /permission denied/,
      );
    }
  });

  it("a check is of a job of the same verification and org, on the database clock, append-only", async () => {
    const [a, b] = await pair();
    const [va, vb] = [await verification(a), await verification(b)];
    const [ja, jb] = [await job(a, va), await job(b, vb)];
    const [c] = await read(a, va, ja);
    expect(new Date(String(c?.recorded_at)).getUTCFullYear()).toBeGreaterThan(2000);
    await expectDbError(read(a, va, jb), /cross|org|not of this verification/i);
    await expectDbError(read(a, vb, jb), /cross|org/i);
    const va2 = await verification(a);
    await expectDbError(read(a, va2, ja), /not of this verification/);
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update verification_checks set result = 'fail' where id = ${c?.id ?? ""}::uuid`,
      ),
      /append-only/,
    );
    await expectDbError(
      queryRows(pgx.admin, sql`delete from verification_checks where id = ${c?.id ?? ""}::uuid`),
      /append-only/,
    );
  });

  it("one open job per verification; a new job is queued; a finished job is final; none is deleted", async () => {
    const [a, b] = await pair();
    const [va, vb] = [await verification(a), await verification(b)];
    await expectDbError(job(a, vb), /cross|org/i);
    const j = await job(a, va);
    await expectDbError(job(a, va), /verification_jobs_one_open/);
    await expectDbError(job(b, vb, 1), /queued and unclaimed/);
    const [r] = await queryRows<{ created_at: string }>(
      pgx.admin,
      sql`select created_at from verification_jobs where id = ${j}::uuid`,
    );
    expect(new Date(String(r?.created_at)).getUTCFullYear()).toBeGreaterThan(2000);
    await queryRows(
      pgx.admin,
      sql`update verification_jobs set status = 'claimed', lease_until = now() + interval '1 minute',
            claim_token = gen_random_uuid(), claims = 1 where id = ${j}::uuid`,
    );
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update verification_jobs set verification_id = ${vb}::uuid where id = ${j}::uuid`,
      ),
      /keeps its verification/,
    );
    await queryRows(
      pgx.admin,
      sql`update verification_jobs set status = 'done', lease_until = null, claim_token = null where id = ${j}::uuid`,
    );
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update verification_jobs set status = 'queued' where id = ${j}::uuid`,
      ),
      /finished job is final/,
    );
    await expectDbError(
      queryRows(pgx.admin, sql`delete from verification_jobs where id = ${j}::uuid`),
      /never deleted/,
    );
    // A re-read is a new job once the first is done; B's queue is its own.
    await job(a, va);
    await job(b, vb);
  });

  it("an erasure tombstones A's evidence and leaves B's bit for bit", async () => {
    const [a, b] = await pair();
    const [va, vb] = [await verification(a), await verification(b)];
    const [ca] = await read(a, va, await job(a, va));
    const [cb] = await read(b, vb, await job(b, vb));
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id)
            values (${a.org}::uuid, now(), gen_random_uuid())`,
      );
    });
    await queryRows(pgx.admin, sql`select * from erasure_redact(${a.org}::uuid)`);
    const ev = async (id: string) =>
      (
        await queryRows<{ e: unknown }>(
          pgx.admin,
          sql`select evidence as e from verification_checks where id = ${id}::uuid`,
        )
      )[0]?.e;
    expect(await ev(ca?.id ?? "")).toEqual({ erased: true });
    expect(await ev(cb?.id ?? "")).toEqual({ title_sha256: "x" });
  });
});

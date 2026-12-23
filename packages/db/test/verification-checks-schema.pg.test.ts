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
  const job = async (
    t: DelegatedTenant,
    v: string,
    claims = 0,
    status = "queued",
  ): Promise<string> => {
    const [r] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into verification_jobs (id, org_id, verification_id, status, run_after, claims, created_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${v}::uuid, ${status}, now(), ${claims}, '2000-01-01Z')
          returning id`,
    );
    return r?.id ?? "";
  };
  const setJob = (j: string, set: ReturnType<typeof sql>) =>
    queryRows(
      pgx.admin,
      sql`update verification_jobs set `.append(set).append(sql` where id = ${j}::uuid`),
    );
  /** queued → claimed: one more claim, a new token, a live lease (ADR-001a). */
  const claim = (j: string) =>
    setJob(
      j,
      sql`status = 'claimed', claims = claims + 1, claim_token = gen_random_uuid(),
          lease_until = now() + interval '1 minute'`,
    );
  /** A queued job of a new verification of `t`, claimed. */
  const claimed = async (t: DelegatedTenant, v: string): Promise<string> => {
    const j = await job(t, v);
    await claim(j);
    return j;
  };
  const decide = (v: string) =>
    queryRows(
      pgx.admin,
      sql`update verifications set state = 'done', verdict = 'VERIFIED', code = null, decided_at = now(),
            payload = null where id = ${v}::uuid`,
    );
  interface ReadOver {
    check?: string;
    result?: string;
    code?: string | null;
    evidence?: string;
    checkedAt?: string;
  }
  const read = (t: DelegatedTenant, v: string, j: string, o: ReadOver = {}) =>
    queryRows<{ id: string; recorded_at: string }>(
      pgx.admin,
      sql`insert into verification_checks (id, org_id, verification_id, job_id, "check", result, code,
            evidence, checked_at, recorded_at)
          values (gen_random_uuid(), ${t.org}::uuid, ${v}::uuid, ${j}::uuid, ${o.check ?? "connector_read"},
            ${o.result ?? "pass"}, ${o.code ?? null}, ${o.evidence ?? '{"title_sha256":"x"}'}::jsonb,
            ${o.checkedAt ?? new Date().toISOString()}::timestamptz, '2000-01-01Z')
          returning id, recorded_at`,
    );

  it("each org reads only its own checks; no tenant role reads or writes the queue", async () => {
    const [a, b] = await pair();
    const ids: Record<string, string> = {};
    for (const t of [a, b]) {
      const v = await verification(t);
      const [c] = await read(t, v, await claimed(t, v));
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
    // Even a grant and a policy given by mistake do not let a non-owner write: the guards refuse.
    const v = await verification(a);
    const j = await claimed(a, v);
    for (const [table, write] of [
      [
        "verification_checks",
        sql`insert into verification_checks (id, org_id, verification_id, job_id, "check", result,
              evidence, checked_at, recorded_at)
            values (gen_random_uuid(), ${a.org}::uuid, ${v}::uuid, ${j}::uuid, 'connector_read', 'pass',
              '{}', now(), now())`,
      ],
      [
        "verification_jobs",
        sql`update verification_jobs set lease_until = lease_until + interval '1 minute' where id = ${j}::uuid`,
      ],
    ] as const) {
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql.raw(`grant select, insert, update on ${table} to levyrail_app`));
          await tx.execute(
            sql.raw(
              `create policy mistake on ${table} to levyrail_app using (true) with check (true)`,
            ),
          );
          await tx.execute(sql`set local role levyrail_app`);
          await tx.execute(write);
        }),
        /written by the verification functions only/,
      );
    }
    await expectDbError(queryRows(pgx.admin, sql`truncate verification_checks`), /append-only/);
    await expectDbError(
      queryRows(pgx.admin, sql`truncate verification_jobs cascade`),
      /never deleted/,
    );
  });

  it("a check is one read of a claimed job of the same verification, before the verdict, append-only", async () => {
    const [a, b] = await pair();
    const [va, vb] = [await verification(a), await verification(b)];
    const [ja, jb] = [await claimed(a, va), await claimed(b, vb)];
    const [c] = await read(a, va, ja);
    expect(new Date(String(c?.recorded_at)).getUTCFullYear()).toBeGreaterThan(2000);
    // Another org's job or verification; another verification's job.
    await expectDbError(read(a, va, jb), /not of this verification/);
    await expectDbError(read(a, vb, jb), /verification_checks_same_org|another org|cross/i);
    const va2 = await verification(a);
    await expectDbError(read(a, va2, ja), /not of this verification/);
    // One row per check of a job; a time in the future; the shape.
    await expectDbError(read(a, va, ja), /one row per check of a job/);
    await read(a, va, ja, { check: "title", result: "fail", code: "title_mismatch" });
    const later = new Date(Date.now() + 3_600_000).toISOString();
    await expectDbError(read(a, va, ja, { check: "status", checkedAt: later }), /in the future/);
    await expectDbError(
      read(a, va, ja, { check: "status", code: "pass" }),
      /verification_checks_shape/,
    );
    await expectDbError(
      read(a, va, ja, { check: "status", result: "fail" }),
      /verification_checks_shape/,
    );
    await expectDbError(
      read(a, va, ja, { check: "status", evidence: JSON.stringify({ x: "y".repeat(16_400) }) }),
      /verification_checks_shape/,
    );
    await expectDbError(
      read(a, va, ja, { check: "status", result: "maybe", code: "x" }),
      /verification_checks_result_known/,
    );
    // Only a claimed job writes: not a queued one, nor a finished one.
    const vq = await verification(a);
    const jq = await job(a, vq);
    await expectDbError(read(a, vq, jq), /claimed job before the verdict/);
    await setJob(ja, sql`status = 'done', lease_until = null, claim_token = null`);
    await expectDbError(read(a, va, ja, { check: "status" }), /claimed job before the verdict/);
    // Never after the verdict, even by a claimed job.
    const vd = await verification(a);
    const jd = await claimed(a, vd);
    await decide(vd);
    await expectDbError(read(a, vd, jd), /claimed job before the verdict/);
    // Append-only.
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

  it("one row per check of a job also under two concurrent inserts: the second fails 23505 (C4 S1)", async () => {
    const [a] = await pair();
    const va = await verification(a);
    const ja = await claimed(a, va);
    let second: Promise<unknown> | undefined;
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(
        sql`insert into verification_checks (id, org_id, verification_id, job_id, "check", result, code,
              evidence, checked_at)
            values (gen_random_uuid(), ${a.org}::uuid, ${va}::uuid, ${ja}::uuid, 'title', 'pass', null,
              '{"title_sha256":"x"}'::jsonb, now())`,
      );
      // the first is not committed: the trigger's EXISTS of the second does not see it
      second = read(a, va, ja, { check: "title" }).then(
        () => null,
        (e: unknown) => e,
      );
      await new Promise((r) => setTimeout(r, 300));
    });
    const err = (await second) as { cause?: { code?: string }; code?: string } | null;
    expect(err?.cause?.code ?? err?.code).toBe("23505");
    const rows = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from verification_checks where job_id = ${ja}::uuid and "check" = 'title'`,
    );
    expect(rows[0]?.n).toBe(1);
  });

  it("a job is queued for a reading verification, one open at a time, and follows the claim cycle", async () => {
    const [a, b] = await pair();
    const [va, vb] = [await verification(a), await verification(b)];
    await expectDbError(job(a, vb), /verification_jobs_same_org|another org|cross/i);
    await expectDbError(job(a, va, 1), /queued and unclaimed/);
    await expectDbError(job(a, va, 0, "claimed"), /queued and unclaimed|verification_jobs_lease/);
    await expectDbError(job(a, va, 0, "done"), /queued and unclaimed/);
    const j = await job(a, va);
    await expectDbError(job(a, va), /verification_jobs_one_open/);
    const [r] = await queryRows<{ created_at: string }>(
      pgx.admin,
      sql`select created_at from verification_jobs where id = ${j}::uuid`,
    );
    expect(new Date(String(r?.created_at)).getUTCFullYear()).toBeGreaterThan(2000);
    // queued: never done unread; claims move by one at a claim only.
    await expectDbError(setJob(j, sql`status = 'done'`), /claim cycle/);
    await expectDbError(setJob(j, sql`claims = 5`), /claim cycle/);
    await expectDbError(
      setJob(
        j,
        sql`status = 'claimed', claim_token = gen_random_uuid(), lease_until = now() + interval '1 minute'`,
      ),
      /claim cycle/,
    );
    await expectDbError(
      setJob(
        j,
        sql`status = 'claimed', claims = 1, claim_token = gen_random_uuid(), lease_until = now() - interval '1 minute'`,
      ),
      /claim cycle/,
    );
    await expectDbError(setJob(j, sql`status = 'claimed', claims = 1`), /claim cycle/);
    // The lease CHECK on its own (triggers off): a claim has a lease and a token, and only a claim.
    for (const set of [
      sql`status = 'claimed'`,
      sql`claim_token = gen_random_uuid()`,
      sql`lease_until = now()`,
      sql`claims = -1`,
    ]) {
      await expectDbError(
        pgx.admin.transaction(async (tx) => {
          await tx.execute(sql`set local session_replication_role = replica`);
          await tx.execute(
            sql`update verification_jobs set `.append(set).append(sql` where id = ${j}::uuid`),
          );
        }),
        /verification_jobs_lease/,
      );
    }
    await claim(j);
    // claimed: no second claim while the lease is live; the holder may extend it.
    await expectDbError(claim(j), /claim cycle/);
    await setJob(j, sql`lease_until = lease_until + interval '1 minute'`);
    await expectDbError(setJob(j, sql`claims = claims - 1`), /claim cycle/);
    await expectDbError(setJob(j, sql`status = 'queued'`), /verification_jobs_lease/);
    await expectDbError(setJob(j, sql`lease_until = now() - interval '1 second'`), /claim cycle/);
    // Back to the queue, then a short claim; once its lease is over, a new claim may take it.
    await setJob(j, sql`status = 'queued', claim_token = null, lease_until = null`);
    await setJob(
      j,
      sql`status = 'claimed', claims = claims + 1, claim_token = gen_random_uuid(),
          lease_until = clock_timestamp() + interval '300 milliseconds'`,
    );
    await new Promise((r) => setTimeout(r, 500));
    await claim(j);
    const [k] = await queryRows<{ claims: number }>(
      pgx.admin,
      sql`select claims from verification_jobs where id = ${j}::uuid`,
    );
    expect(k?.claims).toBe(3);
    await expectDbError(setJob(j, sql`verification_id = ${vb}::uuid`), /keeps its verification/);
    await expectDbError(setJob(j, sql`org_id = ${b.org}::uuid`), /keeps its verification/);
    await expectDbError(setJob(j, sql`created_at = now()`), /keeps its verification/);
    await setJob(j, sql`status = 'done', lease_until = null, claim_token = null`);
    await expectDbError(setJob(j, sql`status = 'queued'`), /finished job is final/);
    await expectDbError(
      queryRows(pgx.admin, sql`delete from verification_jobs where id = ${j}::uuid`),
      /never deleted/,
    );
    // A cancelled job is final too; a re-read is a new job while the verification reads.
    const c = await job(a, va);
    await setJob(c, sql`status = 'cancelled'`);
    await expectDbError(setJob(c, sql`status = 'queued'`), /finished job is final/);
    await job(a, va);
    await job(b, vb);
    // No job for a verification that is done.
    const vd = await verification(a);
    await decide(vd);
    await expectDbError(job(a, vd), /still reading/);
  });

  it("an erasure tombstones A's evidence and leaves B's bit for bit", async () => {
    const [a, b] = await pair();
    const [va, vb] = [await verification(a), await verification(b)];
    const [ca] = await read(a, va, await claimed(a, va));
    const [cb] = await read(b, vb, await claimed(b, vb));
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

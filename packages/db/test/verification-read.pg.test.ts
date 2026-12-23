// REAL POSTGRES: record_verification_read and verifications.object_key, migration 0154 (ADR-032
// §3.3–§3.5, §3.9). Two tenants (A, B). The worker records a claimed job's reads and the verdict;
// a stale claim writes nothing; VERIFIED needs passing reads (rule 6); full's PENDING reads again;
// duplicates stay within the org, the object and what the caller could read.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

interface Read {
  check: string;
  result: string;
  code: string | null;
  evidence: Record<string, unknown>;
  checked_at: string;
}
const pass = (check = "connector_read"): Read => ({
  check,
  result: "pass",
  code: null,
  evidence: { title_sha256: "x" },
  checked_at: new Date().toISOString(),
});
const fail = (check: string, code: string): Read => ({ ...pass(check), result: "fail", code });

describePg("record_verification_read (0154, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vr");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A new verification of `t`, claimed by the worker: its job and token. */
  const claimed = async (t: Org, over: Parameters<typeof w.create>[1] = {}) => {
    const { id } = await w.create(t, over);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    return { id, job: job?.job_id ?? "", token: job?.claim_token ?? "" };
  };
  const record = (
    job: string,
    token: string,
    reads: Read[],
    verdict: string,
    code: string | null,
    o: { failed?: string; matchedBy?: string; objectKey?: string } = {},
  ) =>
    queryRows<{ outcome: string; duplicate_of: string | null }>(
      pgx.worker,
      sql`select * from record_verification_read(${job}::uuid, ${token}::uuid, ${JSON.stringify(reads)}::jsonb,
            ${verdict}, ${code}, ${o.failed ?? null}, ${o.matchedBy ?? "reported"}, ${o.objectKey ?? null})`,
    );

  it("writes the reads, the verdict, its event and the job done in one call; clears the payload", async () => {
    const [a, b] = await w.pair();
    const va = await claimed(a);
    const vb = await claimed(b);
    const [r] = await record(va.job, va.token, [pass(), pass("title")], "VERIFIED", null, {
      objectKey: "obj-1",
    });
    expect(r).toEqual({ outcome: "done", duplicate_of: null });
    expect(await w.verification(va.id)).toMatchObject({
      state: "done",
      verdict: "VERIFIED",
      code: null,
      matched_by: "reported",
      object_key: "obj-1",
      payload: null,
    });
    expect((await w.rows("verification_checks", va.id)).map((c) => c["check"]).sort()).toEqual([
      "connector_read",
      "title",
    ]);
    expect((await w.rows("verification_events", va.id)).map((e) => [e["type"], e["data"]])).toEqual(
      [
        ["verify_only.created", { tier: "lite", wait: "sync" }],
        ["verify_only.completed", { verdict: "VERIFIED" }],
      ],
    );
    expect((await w.rows("verification_jobs", va.id)).map((j) => j["status"])).toEqual(["done"]);
    // B's verification is untouched; the claim is spent; the app cannot record.
    expect(await w.verification(vb.id)).toMatchObject({ state: "reading", verdict: null });
    await expectDbError(record(va.job, va.token, [pass()], "VERIFIED", null), /not a live claim/);
    await expectDbError(
      queryRows(
        pgx.app,
        sql`select * from record_verification_read(${vb.job}::uuid, ${vb.token}::uuid, '[]'::jsonb,
              'UNVERIFIABLE', 'read_failed', null, null, null)`,
      ),
      /permission denied/,
    );
    // MISMATCH names its failed check; the object key is written once, never after.
    const [m] = await record(
      vb.job,
      vb.token,
      [pass(), fail("title", "title_mismatch")],
      "MISMATCH",
      "title_mismatch",
      {
        failed: "title",
      },
    );
    expect(m?.outcome).toBe("done");
    expect(await w.verification(vb.id)).toMatchObject({ verdict: "MISMATCH", failed: "title" });
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update verifications set object_key = 'other' where id = ${va.id}::uuid`,
      ),
      /object key is written once/,
    );
  });

  it("a stale or wrong claim writes nothing (fencing)", async () => {
    const [a] = await w.pair();
    const v = await claimed(a);
    await expectDbError(
      record(v.job, "00000000-0000-4000-8000-000000000000", [pass()], "VERIFIED", null),
      /not a live claim/,
    );
    await w.expire(v.id);
    await expectDbError(record(v.job, v.token, [pass()], "VERIFIED", null), /not a live claim/);
    const again = (await w.claim()).find((r) => r.verification_id === v.id);
    await expectDbError(record(v.job, v.token, [pass()], "VERIFIED", null), /not a live claim/);
    expect(await w.rows("verification_checks", v.id)).toEqual([]);
    await record(v.job, again?.claim_token ?? "", [pass()], "VERIFIED", null);
    expect((await w.verification(v.id))?.["verdict"]).toBe("VERIFIED");
  });

  it("rule 6: VERIFIED needs reads of this job, every one a pass; nothing is kept when refused", async () => {
    const [a] = await w.pair();
    const v = await claimed(a);
    await expectDbError(record(v.job, v.token, [], "VERIFIED", null), /VERIFIED needs reads/);
    await expectDbError(
      record(v.job, v.token, [pass(), fail("title", "title_mismatch")], "VERIFIED", null),
      /VERIFIED needs reads/,
    );
    expect(await w.rows("verification_checks", v.id)).toEqual([]);
    expect((await w.verification(v.id))?.["state"]).toBe("reading");
    await expectDbError(
      record(
        v.job,
        v.token,
        Array.from({ length: 33 }, (_, i) => pass(`c${String(i)}`)),
        "VERIFIED",
        null,
      ),
      /at most 32/,
    );
    // No read at all is never a pass: UNVERIFIABLE is.
    await record(v.job, v.token, [], "UNVERIFIABLE", "no_credential");
    expect(await w.verification(v.id)).toMatchObject({
      verdict: "UNVERIFIABLE",
      code: "no_credential",
    });
    // A failed age check is UNVERIFIABLE and names its check (§3.3); VERIFIED names none.
    const old = await claimed(a);
    await record(
      old.job,
      old.token,
      [fail("age", "object_older_than_token")],
      "UNVERIFIABLE",
      "object_older_than_token",
      {
        failed: "age",
      },
    );
    expect(await w.verification(old.id)).toMatchObject({ verdict: "UNVERIFIABLE", failed: "age" });
    const ok = await claimed(a);
    await record(ok.job, ok.token, [pass()], "VERIFIED", null, { failed: "age" });
    expect(await w.verification(ok.id)).toMatchObject({ verdict: "VERIFIED", failed: null });
  });

  it("full's PENDING reads again after 2, 5 and 15 minutes, then is UNVERIFIABLE; lite's is final", async () => {
    const [a] = await w.pair();
    const lite = await claimed(a);
    await record(lite.job, lite.token, [pass()], "PENDING", "pending");
    expect(await w.verification(lite.id)).toMatchObject({ state: "done", verdict: "PENDING" });
    const full = await claimed(a, { tier: "full" });
    let job = full.job;
    let token = full.token;
    for (const minutes of [2, 5, 15]) {
      const [r] = await record(job, token, [pass()], "PENDING", "pending");
      expect(r?.outcome).toBe("reread");
      expect(await w.verification(full.id)).toMatchObject({
        state: "reading",
        payload: { title: "Launch notes" },
      });
      const [next] = await queryRows<{ id: string; wait: number }>(
        pgx.admin,
        sql`select id, extract(epoch from run_after - created_at)::int as wait from verification_jobs
            where verification_id = ${full.id}::uuid and status = 'queued'`,
      );
      expect(next?.wait).toBe(minutes * 60);
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`update verification_jobs set run_after = now() where id = ${next?.id ?? ""}::uuid`,
        );
      });
      const c = (await w.claim()).find((x) => x.verification_id === full.id);
      job = c?.job_id ?? "";
      token = c?.claim_token ?? "";
    }
    const [last] = await record(job, token, [pass()], "PENDING", "pending");
    expect(last?.outcome).toBe("done");
    expect(await w.verification(full.id)).toMatchObject({
      state: "done",
      verdict: "UNVERIFIABLE",
      code: "pending",
      payload: null,
    });
    expect((await w.rows("verification_jobs", full.id)).map((j) => j["status"])).toEqual([
      "done",
      "done",
      "done",
      "done",
    ]);
  });

  it("a duplicate is an earlier VERIFIED of the same org, account and object, visible to the caller", async () => {
    const [a, b] = await w.pair();
    const verified = async (
      t: Org,
      objectKey: string,
      over: Parameters<typeof w.create>[1] = {},
    ) => {
      const v = await claimed(t, over);
      const [r] = await record(v.job, v.token, [pass()], "VERIFIED", null, { objectKey });
      return { id: v.id, dup: r?.duplicate_of ?? null };
    };
    const first = await verified(a, "page-1");
    expect(first.dup).toBeNull();
    // The same object again: a duplicate of the first, with its event.
    const second = await verified(a, "page-1");
    expect(second.dup).toBe(first.id);
    expect((await w.verification(second.id))?.["duplicate_of"]).toBe(first.id);
    expect((await w.rows("verification_events", second.id)).at(-1)?.["data"]).toEqual({
      verdict: "VERIFIED",
      duplicate_of: first.id,
    });
    // Another object, another account, another org: none.
    expect((await verified(a, "page-2")).dup).toBeNull();
    expect((await verified(a, "page-1", { account: null })).dup).toBeNull();
    expect((await verified(b, "page-1")).dup).toBeNull();
    // A person of B sees all of B's verifications, and none of A's (A has a page-1 with no account).
    const bPerson = await w.person(b, "owner");
    expect(
      (await verified(b, "page-1", { account: null, agent: null, key: null, user: bPerson })).dup,
    ).toBeNull();
    // Another agent of A does not see A's agent's verification; a person sees the org's.
    const [other] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into action_agents (id, org_id, name) values (gen_random_uuid(), ${a.org}::uuid, 'second')
          returning id`,
    );
    const otherKey = await w.key(a, { agent: other?.id ?? "" });
    expect((await verified(a, "page-1", { agent: other?.id ?? "", key: otherKey })).dup).toBeNull();
    const approver = await w.person(a, "approver");
    expect((await verified(a, "page-1", { agent: null, key: null, user: approver })).dup).toBe(
      first.id,
    );
    // Older than 30 days: no longer a duplicate.
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update verifications set decided_at = now() - interval '31 days'
            where org_id = ${a.org}::uuid and object_key = 'page-1' and agent_id is not distinct from ${a.agent}::uuid`,
      );
    });
    expect((await verified(a, "page-1")).dup).toBeNull();
  });

  it("a re-check is never a duplicate of its own chain", async () => {
    const [a] = await w.pair();
    const first = await claimed(a, { tier: "full" });
    await record(first.job, first.token, [pass()], "VERIFIED", null, { objectKey: "page-9" });
    // A re-check of it (the scheduler's row, written as the owner): the same claim and caller.
    const [re] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into verifications (id, org_id, agent_id, api_key_id, created_by_user_id, type, provider,
            account_id, object_id, since, tier, wait, external, expected_sha256, payload, state,
            rechecks_of, created_at)
          select gen_random_uuid(), org_id, agent_id, api_key_id, created_by_user_id, type, provider,
            account_id, object_id, since, tier, wait, external, expected_sha256, '{"title":"Launch notes"}',
            'reading', id, now()
            from verifications where id = ${first.id}::uuid
          returning id`,
    );
    await queryRows(
      pgx.admin,
      sql`insert into verification_jobs (id, org_id, verification_id, run_after, created_at)
          values (gen_random_uuid(), ${a.org}::uuid, ${re?.id ?? ""}::uuid, now(), now())`,
    );
    const job = (await w.claim()).find((r) => r.verification_id === re?.id);
    const [r] = await record(
      job?.job_id ?? "",
      job?.claim_token ?? "",
      [pass()],
      "VERIFIED",
      null,
      {
        objectKey: "page-9",
      },
    );
    expect(r).toEqual({ outcome: "done", duplicate_of: null });
    // An unrelated later verification of the object is a duplicate of the first.
    const other = await claimed(a);
    const [o] = await record(other.job, other.token, [pass()], "VERIFIED", null, {
      objectKey: "page-9",
    });
    expect(o?.duplicate_of).toBe(first.id);
  });
});

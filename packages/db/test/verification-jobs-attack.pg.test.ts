// REAL POSTGRES, attack cases for the reads of a verification and its job queue (ADR-032 §3.9
// part 2: verification_checks and verification_jobs). The builder's file (verification-checks-
// schema.pg.test.ts) holds the acceptance cases; these are what an attacker or a bug would try on
// top of them: a tenant role that tries to write, a job that goes backwards or to another
// verification, a race on the one open job, and the limits of a stored check. Two tenants each.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { apiKeys } from "../src/schema.js";
import { type DelegatedTenant, delegatedTenant } from "./delegated-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const H = "a".repeat(64);

describePg("verification checks and jobs: attack cases (real Postgres)", () => {
  let pgx: FreshPostgres;
  let n = 0;
  beforeAll(async () => {
    pgx = await freshPostgres();
  });
  afterAll(async () => {
    await pgx.close();
  });

  interface Org extends DelegatedTenant {
    notion: string;
    /** A second agent of the same org, with one key of its own. */
    agent2: string;
    key2: string;
  }
  const account = async (org: string, user: string): Promise<string> => {
    const id = randomUUID();
    await queryRows(
      pgx.admin,
      sql`insert into connector_accounts (id, org_id, provider, label, credential_ref, created_by_user_id)
          values (${id}::uuid, ${org}::uuid, 'notion', 'Main', ${`connector/${id}`}, ${user}::uuid)`,
    );
    return id;
  };
  const org = async (name: string): Promise<Org> => {
    const t = await delegatedTenant(pgx, name, 1_000_000n);
    const [a2] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`insert into action_agents (id, org_id, name) values (gen_random_uuid(), ${t.org}::uuid, 'second') returning id`,
    );
    const tag = (0xa0000000 + ++n).toString(16);
    const [k2] = await pgx.admin
      .insert(apiKeys)
      .values({
        orgId: t.org,
        prefix: `lr_test_${tag}`,
        secretHash: "b".repeat(64),
        scopes: ["actions:write"],
        agentId: a2?.id ?? "",
      })
      .returning({ id: apiKeys.id });
    return {
      ...t,
      notion: await account(t.org, t.user),
      agent2: a2?.id ?? "",
      key2: k2?.id ?? "",
    };
  };
  const insert = async (t: Org, over: Record<string, unknown> = {}): Promise<string> => {
    const id = randomUUID();
    const v: Record<string, unknown> = {
      agent_id: t.agent,
      api_key_id: t.keys[0],
      created_by_user_id: null,
      type: "notion.create_page",
      provider: "notion",
      account_id: t.notion,
      object_id: "obj-1",
      external: { source: "api" },
      idempotency_key: `k-${id}`,
      request_sha256: H,
      expected_sha256: H,
      payload: { title: "Launch notes" },
      rechecks_of: null,
      ...over,
    };
    const j = (x: unknown) => (x === null ? null : JSON.stringify(x));
    await queryRows(
      pgx.admin,
      sql`insert into verifications (id, org_id, agent_id, api_key_id, created_by_user_id, type, provider,
            account_id, object_id, since, tier, wait, external, idempotency_key, request_sha256,
            expected_sha256, payload, state, rechecks_of, created_at)
          values (${id}::uuid, ${t.org}::uuid, ${v["agent_id"]}::uuid, ${v["api_key_id"]}::uuid,
            ${v["created_by_user_id"]}::uuid, ${v["type"]}, ${v["provider"]}, ${v["account_id"]}::uuid,
            ${v["object_id"]}, '2026-12-23T09:00:00Z'::timestamptz, 'lite', 'sync',
            ${j(v["external"])}::jsonb, ${v["idempotency_key"]}, ${v["request_sha256"]},
            ${v["expected_sha256"]}, ${j(v["payload"])}::jsonb, 'reading', ${v["rechecks_of"]}::uuid,
            '2000-01-01Z')`,
    );
    return id;
  };
  const chain = (err: unknown): string => {
    const out: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) out.push(e.message);
    return out.join(" <- ");
  };
  const job = async (org: string, v: string, over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    const o: Record<string, unknown> = { status: "queued", claims: 0, ...over };
    await queryRows(
      pgx.admin,
      sql`insert into verification_jobs (id, org_id, verification_id, status, run_after, lease_until, claim_token, claims, created_at)
          values (${id}::uuid, ${org}::uuid, ${v}::uuid, ${o["status"]}, now(), ${o["lease_until"] ?? null}::timestamptz,
                  ${o["claim_token"] ?? null}::uuid, ${o["claims"]}, now())`,
    );
    return id;
  };
  const check = (org: string, v: string, j: string, over: Record<string, unknown> = {}) => {
    const c = { check: `chk_${++n}`, result: "pass", code: null, evidence: {}, ...over };
    return queryRows(
      pgx.admin,
      sql`insert into verification_checks (id, org_id, verification_id, job_id, "check", result, code, evidence, checked_at, recorded_at)
          values (gen_random_uuid(), ${org}::uuid, ${v}::uuid, ${j}::uuid, ${c.check}, ${c.result}, ${c.code},
                  ${JSON.stringify(c.evidence)}::jsonb, now(), now())`,
    );
  };
  /** One step of the claim cycle: a new token, one more claim, a live lease (ADR-001a). */
  const takeJob = (j: string, seconds = 3600) =>
    queryRows(
      pgx.admin,
      sql`update verification_jobs set status = 'claimed', claims = claims + 1,
            claim_token = gen_random_uuid(), lease_until = clock_timestamp() + make_interval(secs => ${seconds})
          where id = ${j}::uuid`,
    );
  const setJob = (j: string, set: ReturnType<typeof sql>) =>
    queryRows(pgx.admin, sql`update verification_jobs set ${set} where id = ${j}::uuid`);
  const claim = () => ({ lease_until: "2030-01-01T00:00:00Z", claim_token: randomUUID() });

  it("a tenant role reads its org's checks and writes nothing; the queue is closed to it (§3.9)", async () => {
    const a = await org(`TenA${++n}`);
    const b = await org(`TenB${++n}`);
    const va = await insert(a);
    const vb = await insert(b);
    const ja = await job(a.org, va);
    const jb = await job(b.org, vb);
    await takeJob(ja);
    await takeJob(jb);
    await check(a.org, va, ja, { evidence: { who: "a" } });
    await check(b.org, vb, jb, { evidence: { who: "b" } });
    const seen = (who: Org) =>
      withOrg(pgx.app, who.org, (tx) =>
        queryRows<{ who: string }>(
          tx,
          sql`select evidence->>'who' as who from verification_checks`,
        ),
      );
    expect((await seen(a)).map((r) => r.who)).toEqual(["a"]);
    expect((await seen(b)).map((r) => r.who)).toEqual(["b"]);
    // the queue: no read, no write, for either tenant.
    for (const who of [a, b]) {
      await expectDbError(
        withOrg(pgx.app, who.org, (tx) => queryRows(tx, sql`select * from verification_jobs`)),
        /permission denied/,
      );
      await expectDbError(
        withOrg(pgx.app, who.org, (tx) =>
          queryRows(tx, sql`update verification_jobs set status = 'cancelled'`),
        ),
        /permission denied/,
      );
    }
    // a check: no insert, no update, no delete, whatever the org named.
    for (const stmt of [
      sql`insert into verification_checks (id, org_id, verification_id, job_id, "check", result, evidence, checked_at, recorded_at)
          values (gen_random_uuid(), ${a.org}::uuid, ${va}::uuid, ${ja}::uuid, 'x', 'pass', '{}', now(), now())`,
      sql`update verification_checks set result = 'pass'`,
      sql`delete from verification_checks`,
    ])
      await expectDbError(
        withOrg(pgx.app, a.org, (tx) => queryRows(tx, stmt)),
        /permission denied|row-level security/,
      );
    // and the worker's login writes none either: only the owner functions do (rule 3).
    await expectDbError(
      withOrg(pgx.worker, a.org, (tx) => check2(tx, a.org, va, ja)),
      /permission denied|written by the verification functions/,
    );
    expect((await seen(a)).length).toBe(1);
  });

  const check2 = (db: Db, org: string, v: string, j: string) =>
    queryRows(
      db,
      sql`insert into verification_checks (id, org_id, verification_id, job_id, "check", result, evidence, checked_at, recorded_at)
          values (gen_random_uuid(), ${org}::uuid, ${v}::uuid, ${j}::uuid, 'http_check', 'pass', '{}', now(), now())`,
    );

  it("an agency reads its clients' checks, a client its own, siblings none (§6 case 8)", async () => {
    const agency = await org(`AgJ${++n}`);
    const c1 = await org(`C1J${++n}`);
    const c2 = await org(`C2J${++n}`);
    for (const c of [c1, c2]) {
      await queryRows(
        pgx.admin,
        sql`update organizations set parent_org_id = ${agency.org}::uuid where id = ${c.org}::uuid`,
      );
      const v = await insert(c);
      const j = await job(c.org, v);
      await takeJob(j);
      await check(c.org, v, j, { evidence: { who: c.org } });
    }
    const seen = async (who: Org) =>
      (
        await withOrg(pgx.app, who.org, (tx) =>
          queryRows<{ who: string }>(
            tx,
            sql`select evidence->>'who' as who from verification_checks`,
          ),
        )
      )
        .map((r) => r.who)
        .sort();
    expect(await seen(agency)).toEqual([c1.org, c2.org].sort());
    expect(await seen(c1)).toEqual([c1.org]);
    expect(await seen(c2)).toEqual([c2.org]);
  });

  it("one open job per verification, under 8 racing inserts; a finished job frees the place (§3.9)", async () => {
    const a = await org(`RaceJ${++n}`);
    const v = await insert(a);
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => job(a.org, v)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results)
      if (r.status === "rejected") expect(chain(r.reason)).toMatch(/verification_jobs_one_open/);
    const [open] = await queryRows<{ id: string }>(
      pgx.admin,
      sql`select id from verification_jobs where verification_id = ${v}::uuid`,
    );
    await queryRows(
      pgx.admin,
      sql`update verification_jobs set status = 'cancelled' where id = ${open?.id ?? ""}::uuid`,
    );
    await job(a.org, v);
  });

  it("a job is born queued and unclaimed, keeps its verification, and a finished job is final (§3.9)", async () => {
    const a = await org(`LifeJ${++n}`);
    const b = await org(`LifeK${++n}`);
    const v = await insert(a);
    const v2 = await insert(a, { object_id: "other" });
    const vb = await insert(b);
    await expectDbError(job(a.org, v, { status: "claimed", ...claim() }), /queued and unclaimed/);
    await expectDbError(job(a.org, v, { status: "done" }), /queued and unclaimed/);
    await expectDbError(job(a.org, v, { claims: 1 }), /queued and unclaimed/);
    await expectDbError(job(a.org, vb), /verification_jobs_same_org|another org|same org/i);
    const j = await job(a.org, v);
    // lease and claim token go together with the claimed state, and every move is a step of the
    // claim cycle (ADR-001a): nothing sets the state by hand.
    await expectDbError(setJob(j, sql`status = 'claimed'`), /verification_jobs_lease|claim cycle/);
    await expectDbError(
      setJob(j, sql`claim_token = gen_random_uuid()`),
      /verification_jobs_lease|claim cycle/,
    );
    await expectDbError(setJob(j, sql`claims = -1`), /verification_jobs_lease|claim cycle/);
    await expectDbError(setJob(j, sql`status = 'finished'`), /status_known|claim cycle/);
    // a queued job is never "done" unread, and a claim needs a new token and exactly one more claim.
    await expectDbError(setJob(j, sql`status = 'done'`), /claim cycle/);
    await expectDbError(
      setJob(
        j,
        sql`status = 'claimed', claims = 2, claim_token = gen_random_uuid(), lease_until = clock_timestamp() + interval '1 hour'`,
      ),
      /claim cycle/,
    );
    await expectDbError(
      setJob(
        j,
        sql`status = 'claimed', claims = 1, claim_token = null, lease_until = clock_timestamp() + interval '1 hour'`,
      ),
      /verification_jobs_lease|claim cycle/,
    );
    await expectDbError(
      setJob(
        j,
        sql`status = 'claimed', claims = 1, claim_token = gen_random_uuid(), lease_until = clock_timestamp() - interval '1 minute'`,
      ),
      /claim cycle/,
    );
    // it cannot move to another verification, another org, or change its birth time.
    await expectDbError(setJob(j, sql`verification_id = ${v2}::uuid`), /keeps its verification/);
    await expectDbError(setJob(j, sql`org_id = ${b.org}::uuid`), /keeps its verification/);
    await expectDbError(setJob(j, sql`created_at = '2000-01-01Z'`), /keeps its verification/);
    // the real claim, then the ways round it.
    await takeJob(j, 1);
    const [held] = await queryRows<{ claim_token: string }>(
      pgx.admin,
      sql`select claim_token from verification_jobs where id = ${j}::uuid`,
    );
    // while the lease is live, nobody else claims it, with the same token or a new one.
    await expectDbError(takeJob(j), /claim cycle/);
    await expectDbError(
      setJob(
        j,
        sql`claims = 2, claim_token = ${held?.claim_token ?? ""}::uuid, lease_until = clock_timestamp() + interval '1 hour'`,
      ),
      /claim cycle/,
    );
    // the holder may extend the lease, never shorten it, and never change the token on the way.
    await expectDbError(
      setJob(j, sql`lease_until = lease_until - interval '1 second'`),
      /claim cycle/,
    );
    await expectDbError(setJob(j, sql`claim_token = gen_random_uuid()`), /claim cycle/);
    await setJob(j, sql`lease_until = lease_until + interval '1 hour'`);
    // back to the queue only with the claims it has, and without lease or token.
    await expectDbError(
      setJob(j, sql`status = 'queued', lease_until = null, claim_token = null, claims = 0`),
      /claim cycle/,
    );
    await setJob(j, sql`status = 'queued', lease_until = null, claim_token = null`);
    // an expired lease can be taken over, with a new token and one more claim.
    await takeJob(j, 1);
    await new Promise((r) => setTimeout(r, 1300));
    await takeJob(j);
    const [now2] = await queryRows<{ claims: number; claim_token: string }>(
      pgx.admin,
      sql`select claims, claim_token from verification_jobs where id = ${j}::uuid`,
    );
    expect(now2?.claims).toBe(3);
    expect(now2?.claim_token).not.toBe(held?.claim_token);
    // finished is final: no way back, and not even the owner deletes a job.
    await queryRows(
      pgx.admin,
      sql`update verification_jobs set status = 'done', lease_until = null, claim_token = null where id = ${j}::uuid`,
    );
    for (const to of ["queued", "cancelled", "done"])
      await expectDbError(
        queryRows(
          pgx.admin,
          sql`update verification_jobs set status = ${to}, lease_until = null, claim_token = null where id = ${j}::uuid`,
        ),
        /final/,
      );
    await expectDbError(
      queryRows(pgx.admin, sql`delete from verification_jobs where id = ${j}::uuid`),
      /never deleted/,
    );
    await expectDbError(
      queryRows(pgx.admin, sql`truncate verification_jobs, verification_checks`),
      /never deleted|append-only|not allowed|cannot/i,
    );
  });

  it("a check is of a job of its own verification and org, and is bounded and append-only (§3.9)", async () => {
    const a = await org(`ChkJ${++n}`);
    const b = await org(`ChkK${++n}`);
    const va = await insert(a);
    const va2 = await insert(a, { object_id: "other" });
    const vb = await insert(b);
    const ja = await job(a.org, va);
    const jb = await job(b.org, vb);
    await takeJob(ja);
    await takeJob(jb);
    await check(a.org, va, ja);
    // a job of another verification of the same org, and of another org's verification.
    await expectDbError(check(a.org, va2, ja), /the job is not of this verification/);
    await expectDbError(check(a.org, va, jb), /not of this verification|same_org|another org/i);
    await expectDbError(check(a.org, vb, jb), /same_org|another org|same org/i);
    await expectDbError(check(b.org, va, ja), /same_org|another org|same org/i);
    // shapes: name, result, code, evidence kind and size.
    for (const [name, over] of [
      ["upper-case name", { check: "HttpCheck" }],
      ["name with a space", { check: "http check" }],
      ["name of 65 characters", { check: `a${"b".repeat(64)}` }],
      ["empty name", { check: "" }],
      ["result PASS", { result: "PASS" }],
      ["result ok", { result: "ok" }],
      ["code with a capital", { code: "Title" }],
      ["code of 65 characters", { code: `a${"b".repeat(64)}` }],
      ["evidence an array", { evidence: [] }],
      ["evidence a string", { evidence: "x" }],
      ["evidence null", { evidence: null }],
    ] as const)
      await expectDbError(check(a.org, va, ja, over), /verification_checks_|null value/).catch(
        (e: unknown) => {
          throw new Error(`${name}: ${String(e)}`);
        },
      );
    // the size limit holds to the byte of the stored text: under it passes, over it does not.
    const filler = (bytes: number) => ({ p: "x".repeat(bytes - '{"p": ""}'.length) });
    await check(a.org, va, ja, { evidence: filler(16384) });
    await expectDbError(
      check(a.org, va, ja, { evidence: filler(16385) }),
      /verification_checks_shape/,
    );
    await expectDbError(
      check(a.org, va, ja, { evidence: { p: "\u00e9".repeat(8200) } }),
      /verification_checks_shape/,
    );
    // append-only, for the owner too.
    await expectDbError(
      queryRows(pgx.admin, sql`update verification_checks set result = 'fail'`),
      /append-only|not allowed|cannot/i,
    );
    await expectDbError(
      queryRows(pgx.admin, sql`delete from verification_checks`),
      /append-only|not allowed|cannot/i,
    );
    await expectDbError(
      queryRows(pgx.admin, sql`truncate verification_checks`),
      /append-only|not allowed|cannot/i,
    );
  });

  it("a read is written before the verdict, by the job that holds the claim, once per check (§3.9, rule 6)", async () => {
    const a = await org(`WrJ${++n}`);
    const v = await insert(a);
    const j = await job(a.org, v);
    // a queued job holds no claim: nothing is written for it.
    await expectDbError(check(a.org, v, j), /written by a claimed job before the verdict/);
    await takeJob(j);
    await check(a.org, v, j, { check: "http_check" });
    // one row per check of a job: a second answer to the same question is refused, a new name is not.
    await expectDbError(
      check(a.org, v, j, { check: "http_check", result: "fail", code: "wrong" }),
      /one row per check/,
    );
    await check(a.org, v, j, { check: "rest_readback", result: "fail", code: "wrong" });
    // a check cannot claim to be from the future, beyond the 5 minutes of a clock's slack.
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`insert into verification_checks (id, org_id, verification_id, job_id, "check", result, evidence, checked_at, recorded_at)
            values (gen_random_uuid(), ${a.org}::uuid, ${v}::uuid, ${j}::uuid, 'later', 'pass', '{}', now() + interval '1 hour', now())`,
      ),
      /in the future/,
    );
    // the recorded time is the database's, whatever the insert said.
    const [t] = await queryRows<{ ok: boolean }>(
      pgx.admin,
      sql`select max(recorded_at) > now() - interval '1 minute' as ok from verification_checks where job_id = ${j}::uuid`,
    );
    expect(t?.ok).toBe(true);
    // the verdict is written: no read is added after it, even by the job that still holds the claim
    // (a late worker must not add evidence to a verdict already given: rule 6).
    await queryRows(
      pgx.admin,
      sql`update verifications set state = 'done', verdict = 'MISMATCH', code = 'title_mismatch',
            failed = 'title', decided_at = now(), payload = null where id = ${v}::uuid`,
    );
    await expectDbError(check(a.org, v, j), /written by a claimed job before the verdict/);
    // and a job is not opened for a verification that has its verdict.
    await expectDbError(job(a.org, v), /still reading/);
    // finishing the job releases it, and a finished job writes nothing either.
    await queryRows(
      pgx.admin,
      sql`update verification_jobs set status = 'done', lease_until = null, claim_token = null where id = ${j}::uuid`,
    );
    await expectDbError(check(a.org, v, j), /written by a claimed job before the verdict/);
    const [c] = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from verification_checks where job_id = ${j}::uuid`,
    );
    expect(c?.n).toBe(2);
  });
});

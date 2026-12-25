// REAL POSTGRES: verification_signatures and verification_sign_jobs, migration 0162 (ADR-032 §3.6,
// §3.9). Two tenants (A, B). The database queues one signing job in the transaction that decides a
// verification, never before and never for an erased org; only the worker claims or releases one;
// no runtime role writes a signature; a tenant reads only its own org's signatures.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { verificationSignature, withOrg } from "../src/index.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

const MIGRATIONS = join(import.meta.dirname, "..", "drizzle");
const MIGRATION = "0162_verification_signatures.sql";

const read = () => [
  {
    check: "connector_read",
    result: "pass",
    code: null,
    evidence: { title_sha256: "x" },
    checked_at: new Date().toISOString(),
  },
];

describePg("verification signing queue and store (0162, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let kid = "";

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vs");
    const [k] = await queryRows<{ kid: string }>(
      pgx.admin,
      sql`select (add_receipt_signing_key('lr-202612-' || left(encode(sha256(decode(repeat('11', 32), 'hex')), 'hex'), 8),
                  decode(repeat('11', 32), 'hex'), 'https://levyrail.test')).kid`,
    );
    kid = k?.kid ?? "";
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A verification of `t`, claimed for reading by the worker. */
  const reading = async (t: Org) => {
    const { id } = await w.create(t);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    return { id, job: job?.job_id ?? "", token: job?.claim_token ?? "" };
  };
  /** A verification of `t`, decided VERIFIED by the worker. */
  const decided = async (t: Org) => {
    const v = await reading(t);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${v.job}::uuid, ${v.token}::uuid,
            ${JSON.stringify(read())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
    );
    return v.id;
  };
  const signJobs = (v: string) =>
    queryRows<{ id: string; status: string; claims: number; lapses: number; org_id: string }>(
      pgx.admin,
      sql`select id, status, claims, lapses, org_id from verification_sign_jobs where verification_id = ${v}::uuid`,
    );
  const claimSign = () =>
    queryRows<{
      job_id: string;
      claim_token: string;
      verification_id: string;
      org_id: string;
      claims: number;
    }>(pgx.worker, sql`select * from claim_verification_sign_job(100, 60)`);
  /** The owner's insert, as the writer of the next migration will do it. */
  const ownerInsert = (org: string, v: string) =>
    queryRows(
      pgx.admin,
      sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature)
          values (gen_random_uuid(), ${org}::uuid, ${v}::uuid, ${kid}, '{}'::bytea,
                  sha256('{}'::bytea), decode(repeat('22', 64), 'hex'))`,
    );

  it("queues one signing job when a verification is decided, in that transaction, for each org", async () => {
    const [a, b] = await w.pair();
    const ra = await reading(a);
    expect(await signJobs(ra.id)).toEqual([]); // nothing while reading
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${ra.job}::uuid, ${ra.token}::uuid,
            ${JSON.stringify(read())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
    );
    const vb = await decided(b);
    const ja = await signJobs(ra.id);
    const jb = await signJobs(vb);
    expect(ja).toMatchObject([{ status: "queued", claims: 0, org_id: a.org }]);
    expect(jb).toMatchObject([{ status: "queued", claims: 0, org_id: b.org }]);
  });

  it("a decision that is rolled back leaves no signing job", async () => {
    const [a] = await w.pair();
    const r = await reading(a);
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(
          sql`select * from record_verification_read(${r.job}::uuid, ${r.token}::uuid,
                ${JSON.stringify(read())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
        );
        // queued inside the deciding transaction, invisible outside it before commit
        expect(
          await queryRows(
            tx,
            sql`select 1 from verification_sign_jobs where verification_id = ${r.id}::uuid`,
          ),
        ).toHaveLength(1);
        expect(await signJobs(r.id)).toEqual([]);
        throw new Error("rolled back on purpose");
      }),
      /rolled back on purpose/,
    );
    expect(await signJobs(r.id)).toEqual([]);
    expect(await w.verification(r.id)).toMatchObject({ state: "reading" });
  });

  it("only the worker claims and releases; a released job waits for its retry time", async () => {
    const [a, b] = await w.pair();
    const va = await decided(a);
    const vb = await decided(b);
    for (const role of [pgx.app]) {
      await expectDbError(
        queryRows(role, sql`select * from claim_verification_sign_job(100, 60)`),
        /permission denied/,
      );
      await expectDbError(
        queryRows(
          role,
          sql`select release_verification_sign_job(${randomUUID()}::uuid, ${randomUUID()}::uuid, 60)`,
        ),
        /permission denied/,
      );
    }
    const claimed = (await claimSign()).filter((c) => [va, vb].includes(c.verification_id));
    expect(claimed.map((c) => c.verification_id).sort()).toEqual([va, vb].sort());
    expect(claimed.find((c) => c.verification_id === va)?.org_id).toBe(a.org);
    expect((await claimSign()).filter((c) => [va, vb].includes(c.verification_id))).toEqual([]);

    const ca = claimed.find((c) => c.verification_id === va);
    const [stale] = await queryRows<{ ok: boolean }>(
      pgx.worker,
      sql`select release_verification_sign_job(${ca?.job_id}::uuid, ${randomUUID()}::uuid, 1) as ok`,
    );
    expect(stale?.ok).toBe(false);
    const [ok] = await queryRows<{ ok: boolean }>(
      pgx.worker,
      sql`select release_verification_sign_job(${ca?.job_id}::uuid, ${ca?.claim_token}::uuid, 3600) as ok`,
    );
    expect(ok?.ok).toBe(true);
    expect(await signJobs(va)).toMatchObject([{ status: "queued", claims: 1 }]);
    expect((await claimSign()).filter((c) => c.verification_id === va)).toEqual([]); // an hour away
  });

  it("no tenant role reads or writes the queue", async () => {
    const [a] = await w.pair();
    const v = await decided(a);
    await expectDbError(
      withOrg(pgx.app, a.org, (tx) => queryRows(tx, sql`select * from verification_sign_jobs`)),
      /permission denied/,
    );
    await expectDbError(
      withOrg(pgx.app, a.org, (tx) =>
        queryRows(
          tx,
          sql`insert into verification_sign_jobs (id, org_id, verification_id, run_after, created_at)
              values (gen_random_uuid(), ${a.org}::uuid, ${v}::uuid, now(), now())`,
        ),
      ),
      /permission denied/,
    );
    await expectDbError(
      queryRows(
        pgx.worker,
        sql`update verification_sign_jobs set status = 'done' where verification_id = ${v}::uuid`,
      ),
      /permission denied/,
    );
  });

  it("an erased org's decision queues nothing, and its queued job is cancelled at the claim", async () => {
    const [a, b] = await w.pair();
    const queued = await decided(a);
    const rb = await reading(b);
    const later = await reading(a);
    await queryRows(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`gone-${randomUUID()}@example.test`})
                     returning id),
               r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                     select gen_random_uuid(), p.id, array[${a.org}::uuid], ${"ef".repeat(32)}, 'op', 'asked', '{}'::jsonb
                       from p returning id)
          insert into org_content_erasures (org_id, erased_at, erasure_request_id)
          select ${a.org}::uuid, now(), r.id from r`,
    );
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${later.job}::uuid, ${later.token}::uuid,
            ${JSON.stringify(read())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
    );
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${rb.job}::uuid, ${rb.token}::uuid,
            ${JSON.stringify(read())}::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`,
    );
    expect(await signJobs(later.id)).toEqual([]);
    expect(await signJobs(rb.id)).toMatchObject([{ status: "queued" }]); // B is untouched
    const claimed = await claimSign();
    expect(claimed.map((c) => c.verification_id)).not.toContain(queued);
    expect(claimed.map((c) => c.verification_id)).toContain(rb.id);
    expect(await signJobs(queued)).toMatchObject([{ status: "cancelled" }]);
  });

  it("no runtime role writes a signature; the owner writes one of a decided verification only", async () => {
    const [a] = await w.pair();
    const v = await decided(a);
    const r = await reading(a);
    for (const role of [pgx.app, pgx.worker]) {
      await expectDbError(
        withOrg(role, a.org, (tx) =>
          queryRows(
            tx,
            sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature)
                values (gen_random_uuid(), ${a.org}::uuid, ${v}::uuid, ${kid}, '{}'::bytea,
                        sha256('{}'::bytea), decode(repeat('22', 64), 'hex'))`,
          ),
        ),
        /permission denied/,
      );
    }
    await expectDbError(ownerInsert(a.org, r.id), /only a decided verification is signed/);
    // the owner cannot end a claimed job as done before the signature exists
    const job = (await claimSign()).find((c) => c.verification_id === v);
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update verification_sign_jobs set status = 'done', lease_until = null, claim_token = null
                               where id = ${job?.job_id}::uuid`,
      ),
      /done only once its verification is signed/,
    );
    await ownerInsert(a.org, v);
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update verification_signatures set kid = kid where verification_id = ${v}::uuid`,
      ),
      /append-only/,
    );
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`delete from verification_signatures where verification_id = ${v}::uuid`,
      ),
      /append-only/,
    );
  });

  it("a signature names a verification of its own org; each org reads only its own", async () => {
    const [a, b] = await w.pair();
    const va = await decided(a);
    const vb = await decided(b);
    await expectDbError(ownerInsert(a.org, vb), /cross-tenant reference: verification_id/);
    await ownerInsert(a.org, va);
    await ownerInsert(b.org, vb);
    const seen = (org: string) =>
      withOrg(pgx.app, org, (tx) =>
        queryRows<{ verification_id: string }>(
          tx,
          sql`select verification_id from verification_signatures`,
        ),
      );
    expect((await seen(a.org)).map((s) => s.verification_id)).toEqual([va]);
    expect((await seen(b.org)).map((s) => s.verification_id)).toEqual([vb]);
  });

  it("verificationSignature serves the compact JWS of the session org's row only", async () => {
    const [a, b] = await w.pair();
    const va = await decided(a);
    const vb = await decided(b);
    const asOrg = (org: string, v: string) =>
      withOrg(pgx.app, org, (tx) => verificationSignature(tx, v));
    expect(await asOrg(a.org, va)).toBeNull(); // pending
    await ownerInsert(a.org, va);
    const s = await asOrg(a.org, va);
    expect(s?.kid).toBe(kid);
    const [h, p, sig] = (s?.jws ?? "").split(".");
    expect(JSON.parse(Buffer.from(h ?? "", "base64url").toString("utf8"))).toEqual({
      alg: "EdDSA",
      kid,
      typ: "levyrail-verification+jws",
    });
    expect(Buffer.from(h ?? "", "base64url").toString("utf8")).toBe(
      `{"alg":"EdDSA","kid":"${kid}","typ":"levyrail-verification+jws"}`,
    );
    expect(Buffer.from(p ?? "", "base64url").toString("utf8")).toBe("{}");
    expect(Buffer.from(sig ?? "", "base64url")).toEqual(Buffer.alloc(64, 0x22));
    expect(await asOrg(b.org, va)).toBeNull(); // another org's verification
    expect(await asOrg(b.org, vb)).toBeNull();
  });

  it("the give-up path queues a signing job too, and a later change of the row queues no second one", async () => {
    const [a, b] = await w.pair();
    const vb = await decided(b); // first: its helper claims every queued read
    const { id } = await w.create(a);
    for (let i = 0; i < 5; i++) {
      expect((await w.claim()).some((r) => r.verification_id === id)).toBe(true);
      await w.expire(id);
    }
    await w.claim(); // the sixth claim gives up: UNKNOWN, decided
    expect(await w.verification(id)).toMatchObject({ state: "done" });
    expect(await signJobs(id)).toMatchObject([{ status: "queued", org_id: a.org }]);
    // the decided row changes again (its payload is cleared): still one job
    await queryRows(pgx.admin, sql`update verifications set payload = null where id = ${id}::uuid`);
    expect(await signJobs(id)).toHaveLength(1);
    expect(await signJobs(vb)).toHaveLength(1);
  });

  it("an erasure keeps a signed JWS byte for byte; a job queued but unsigned ends without a signature", async () => {
    const [a, b] = await w.pair();
    const signed = await decided(a);
    const pending = await decided(a);
    const other = await decided(b);
    await ownerInsert(a.org, signed);
    await ownerInsert(b.org, other);
    const jwsOf = (org: string, v: string) =>
      withOrg(pgx.app, org, (tx) => verificationSignature(tx, v));
    const before = await jwsOf(a.org, signed);
    const otherBefore = await jwsOf(b.org, other);
    const [p] = await queryRows<{ person: string }>(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`vs-${randomUUID()}@example.test`})
                     returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${a.org}::uuid, 'Owner', p.id from p
          returning person_id as person`,
    );
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [a.org]); // prettier-ignore
    await pgx.adminPool.query("select * from erase_account($1::uuid, 'operator one', 'request #1', false)", [p?.person]); // prettier-ignore
    const [after] = await queryRows<{ jws: string }>(
      pgx.admin,
      sql`select encode(payload, 'hex') || encode(signature, 'hex') as jws
          from verification_signatures where verification_id = ${signed}::uuid`,
    );
    expect(after?.jws).toBe(
      Buffer.from((before?.jws ?? "").split(".")[1] ?? "", "base64url").toString("hex") +
        Buffer.from((before?.jws ?? "").split(".")[2] ?? "", "base64url").toString("hex"),
    );
    expect((await claimSign()).map((c) => c.verification_id)).not.toContain(pending);
    expect(await signJobs(pending)).toMatchObject([{ status: "cancelled" }]);
    expect(
      await queryRows(
        pgx.admin,
        sql`select 1 from verification_signatures where verification_id = ${pending}::uuid`,
      ),
    ).toEqual([]);
    expect(await jwsOf(b.org, other)).toEqual(otherBefore); // the other org is untouched
  });

  it("an expired lease is claimed again with a new token; the old token, or a lapsed one, releases nothing", async () => {
    const [a, b] = await w.pair();
    const v = await decided(a);
    const vb = await decided(b);
    const first = (await claimSign()).find((c) => c.verification_id === v);
    const lapse = () =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`update verification_sign_jobs set lease_until = now() - interval '1 second'
              where verification_id = ${v}::uuid and status = 'claimed'`,
        );
      });
    await lapse();
    const release = (job: string | undefined, token: string | undefined) =>
      queryRows<{ ok: boolean }>(
        pgx.worker,
        sql`select release_verification_sign_job(${job}::uuid, ${token}::uuid, 1) as ok`,
      ).then((r) => r[0]?.ok);
    expect(await release(first?.job_id, first?.claim_token)).toBe(false); // lapsed
    const second = (await claimSign()).find((c) => c.verification_id === v);
    expect(second?.job_id).toBe(first?.job_id);
    expect(second?.claim_token).not.toBe(first?.claim_token);
    expect(await signJobs(v)).toMatchObject([{ status: "claimed", claims: 2 }]);
    expect(await release(first?.job_id, first?.claim_token)).toBe(false); // the old token
    expect(await signJobs(v)).toMatchObject([{ status: "claimed", claims: 2 }]);
    expect(await signJobs(vb)).toMatchObject([{ status: "claimed", claims: 1 }]); // B untouched
  });

  it("the migration's backfill queues one job per decided verification, none while reading or for an erased org", async () => {
    const [a, b] = await w.pair();
    const old = await decided(a);
    const oldB = await decided(b);
    const stillReading = await reading(a);
    // as before the migration: decided rows with no signing job (rows written with triggers off)
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`delete from verification_sign_jobs where verification_id in (${old}::uuid, ${oldB}::uuid)`,
      );
    });
    await queryRows(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`gone-${randomUUID()}@example.test`})
                     returning id),
               r as (insert into erasure_requests (id, person_id, org_ids, email_sha256, requested_by, reason, counts)
                     select gen_random_uuid(), p.id, array[${b.org}::uuid], ${"ef".repeat(32)}, 'op', 'asked', '{}'::jsonb
                       from p returning id)
          insert into org_content_erasures (org_id, erased_at, erasure_request_id)
          select ${b.org}::uuid, now(), r.id from r`,
    );
    const file = readFileSync(join(MIGRATIONS, MIGRATION), "utf8");
    const backfill = file.slice(file.lastIndexOf("INSERT INTO verification_sign_jobs"));
    expect(backfill).toMatch(/^INSERT INTO verification_sign_jobs[\s\S]*v\.state = 'done'/);
    await pgx.adminPool.query(
      `${backfill.trim().replace(/;$/, "")} AND v.id IN ($1::uuid, $2::uuid, $3::uuid)`,
      [old, oldB, stillReading.id],
    );
    expect(await signJobs(old)).toMatchObject([{ status: "queued", org_id: a.org }]);
    expect(await signJobs(oldB)).toEqual([]); // erased org
    expect(await signJobs(stillReading.id)).toEqual([]);
  });

  it("the erasure gate refuses a new signature of an erased org, even from the owner", async () => {
    const [a, b] = await w.pair();
    const va = await decided(a);
    const vb = await decided(b);
    const [p] = await queryRows<{ person: string }>(
      pgx.admin,
      sql`with p as (insert into people (id, email) values (gen_random_uuid(), ${`vs-${randomUUID()}@example.test`})
                     returning id)
          insert into users (id, org_id, display_name, person_id)
          select gen_random_uuid(), ${a.org}::uuid, 'Owner', p.id from p
          returning person_id as person`,
    );
    await pgx.adminPool.query("select lock_account($1::uuid, 'operator one', 'erasure request')", [a.org]); // prettier-ignore
    await pgx.adminPool.query("select * from erase_account($1::uuid, 'operator one', 'request #1', false)", [p?.person]); // prettier-ignore
    await expectDbError(ownerInsert(a.org, va), /content_erased/);
    await ownerInsert(b.org, vb); // the other org still signs
  });

  it("releases never end a job; the 10th lapsed lease cancels it at the next claim", async () => {
    const [a, b] = await w.pair();
    const v = await decided(a);
    const vb = await decided(b);
    const forge = (set: ReturnType<typeof sql>) =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(
          sql`update verification_sign_jobs set `
            .append(set)
            .append(sql` where verification_id = ${v}::uuid`),
        );
      });
    // released 40 times (signing off, retried refusals): still handed out, no lapse counted
    await forge(sql`claims = 40`);
    const c = (await claimSign()).find((r) => r.verification_id === v);
    expect(c?.claims).toBe(41);
    const [rel] = await queryRows<{ ok: boolean }>(
      pgx.worker,
      sql`select release_verification_sign_job(${c?.job_id}::uuid, ${c?.claim_token}::uuid, 1) as ok`,
    );
    expect(rel?.ok).toBe(true);
    expect(await signJobs(v)).toMatchObject([{ status: "queued", claims: 41, lapses: 0 }]);
    await forge(sql`run_after = now() - interval '1 second'`);
    // a lease that runs out is a lapse
    const d = (await claimSign()).find((r) => r.verification_id === v);
    await forge(sql`lease_until = now() - interval '1 second'`);
    const e = (await claimSign()).find((r) => r.verification_id === v);
    expect(e?.job_id).toBe(d?.job_id);
    expect(await signJobs(v)).toMatchObject([{ status: "claimed", claims: 43, lapses: 1 }]);
    // the 10th lapse ends it
    await forge(sql`lapses = 8, lease_until = now() - interval '1 second'`);
    expect((await claimSign()).some((r) => r.verification_id === v)).toBe(true); // 9th lapse: handed out
    await forge(sql`lease_until = now() - interval '1 second'`);
    expect((await claimSign()).some((r) => r.verification_id === v)).toBe(false);
    expect(await signJobs(v)).toMatchObject([{ status: "cancelled", lapses: 10 }]);
    expect(await signJobs(vb)).toMatchObject([{ status: "claimed", claims: 1, lapses: 0 }]); // B untouched
  });
});

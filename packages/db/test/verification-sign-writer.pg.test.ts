// REAL POSTGRES: verification_sign_input and record_verification_signature, migration 0163
// (ADR-032 §3.6). Two tenants (A, B). The builder gives exactly the 17 keys of §3.6 (all but iss)
// for the holder of a live claim; the writer stores only the bytes of that payload, under an active
// key whose issuer is iss, once per key; an erased org is refused; no tenant role calls either.
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { verificationSignature, withOrg } from "../src/index.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { H, type Org, verificationWorld } from "./verification-fixtures.js";

const ISS = "https://levyrail.test";
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const read = (check: string, result: string, at: string) => ({
  check,
  result,
  code: result === "pass" ? null : check,
  evidence: { title_sha256: "x" },
  checked_at: at,
});

describePg("verification signing builder and writer (0163, real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  const kids: Record<string, string> = {};

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vw");
    for (const [name, byte] of [
      ["live", "11"],
      ["revoked", "12"],
      ["other", "13"],
      ["future", "14"],
    ] as const) {
      const [k] = await queryRows<{ kid: string }>(
        pgx.admin,
        sql`select (add_receipt_signing_key('lr-202612-' || left(encode(sha256(decode(repeat(${byte}, 32), 'hex')), 'hex'), 8),
                    decode(repeat(${byte}, 32), 'hex'), ${name === "other" ? "https://other.test" : ISS},
                    ${name === "revoked" || name === "future" ? new Date(Date.now() + 25 * 3600_000).toISOString() : null}::timestamptz)).kid`,
      );
      kids[name] = k?.kid ?? "";
    }
    await queryRows(
      pgx.admin,
      sql`select revoke_receipt_signing_key(${kids["revoked"]}, 'compromised')`,
    );
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A verification of `t` decided with `verdict` and `reads`; its signing job claimed. */
  const signable = async (
    t: Org,
    verdict = "VERIFIED",
    reads = [
      read("title", "pass", "2026-12-24T12:00:03.120Z"),
      read("page_found", "pass", "2026-12-24T12:00:03.120Z"),
    ],
  ) => {
    const { id } = await w.create(t);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    const code =
      verdict === "VERIFIED" ? null : verdict === "NOT_FOUND" ? "page_not_found" : "title";
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
            ${JSON.stringify(reads)}::jsonb, ${verdict}, ${code}, ${verdict === "MISMATCH" ? "title" : null},
            'reported', 'obj-1')`,
    );
    const [s] = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_verification_sign_job(100, 60) where verification_id = ${id}::uuid`,
    );
    return { id, job: s?.job_id ?? "", token: s?.claim_token ?? "" };
  };
  const input = (job: string, token: string) =>
    queryRows<{ p: Record<string, unknown> }>(
      pgx.worker,
      sql`select verification_sign_input(${job}::uuid, ${token}::uuid) as p`,
    ).then((r) => r[0]?.p);
  /** The bytes a signer would sign: the JCS of the builder's content plus iss. */
  const bytesOf = (p: Record<string, unknown>, iss = ISS) =>
    queryRows<{ t: string }>(
      pgx.admin,
      sql`select receipt_jcs(${JSON.stringify(p)}::jsonb || jsonb_build_object('iss', ${iss}::text)) as t`,
    ).then((r) => r[0]?.t ?? "");
  const record = (job: string, token: string, payload: string, kid = kids["live"] ?? "") =>
    queryRows(
      pgx.worker,
      sql`select record_verification_signature(${job}::uuid, ${token}::uuid, convert_to(${payload}, 'UTF8'),
            sha256(convert_to(${payload}, 'UTF8')), ${kid}, decode(repeat('22', 64), 'hex'))`,
    );
  const end = (job: string, token: string) =>
    queryRows<{ ok: boolean }>(
      pgx.worker,
      sql`select end_verification_sign_job(${job}::uuid, ${token}::uuid) as ok`,
    ).then((r) => r[0]?.ok);
  const jobStatus = async (job: string) =>
    (
      await queryRows<{ status: string }>(
        pgx.admin,
        sql`select status from verification_sign_jobs where id = ${job}::uuid`,
      )
    )[0]?.status;

  it("builds exactly the 17 keys of §3.6 from the decided row and its reads, in the vectors' order", async () => {
    const [a] = await w.pair();
    const s = await signable(a, "MISMATCH", [
      read("title", "fail", "2026-12-24T12:00:03.120Z"),
      read("page_found", "pass", "2026-12-24T12:00:03.120Z"),
      read("author", "pass", "2026-12-24T12:00:01.000Z"),
    ]);
    const p = await input(s.job, s.token);
    const v = await w.verification(s.id);
    expect(Object.keys(p ?? {}).sort()).toEqual(
      [
        "schema",
        "verification_id",
        "type",
        "provider",
        "object_sha256",
        "since",
        "since_by",
        "expected_sha256",
        "verdict",
        "code",
        "checks",
        "matched_by",
        "failed",
        "external_sha256",
        "duplicate_of",
        "rechecks_of",
        "tier",
      ].sort(),
    );
    expect(p).toEqual({
      schema: "levyrail.verification_receipt.v1",
      verification_id: s.id,
      type: "notion.create_page",
      provider: "notion",
      object_sha256: sha("notion:obj-1"),
      since: new Date(String(v?.["since"])).toISOString(),
      since_by: "caller",
      expected_sha256: H,
      verdict: "MISMATCH",
      code: "title",
      checks: [
        { check: "author", result: "pass", checked_at: "2026-12-24T12:00:01.000Z" },
        { check: "page_found", result: "pass", checked_at: "2026-12-24T12:00:03.120Z" },
        { check: "title", result: "fail", checked_at: "2026-12-24T12:00:03.120Z" },
      ],
      matched_by: "reported",
      failed: "title",
      external_sha256: sha('{"source":"n8n"}'),
      duplicate_of: null,
      rechecks_of: null,
      tier: "lite",
    });
    expect(JSON.stringify(p)).not.toMatch(/obj-1|n8n|Launch notes/); // no object id, external or expected text
  });

  it("stores the exact bytes under an active key, ends the job, and GET serves them", async () => {
    const [a, b] = await w.pair();
    const s = await signable(a);
    const payload = await bytesOf((await input(s.job, s.token)) ?? {});
    await record(s.job, s.token, payload);
    expect(await jobStatus(s.job)).toBe("done");
    const got = await withOrg(pgx.app, a.org, (tx) => verificationSignature(tx, s.id));
    expect(got?.kid).toBe(kids["live"]);
    expect(Buffer.from(got?.jws.split(".")[1] ?? "", "base64url").toString("utf8")).toBe(payload);
    expect(await withOrg(pgx.app, b.org, (tx) => verificationSignature(tx, s.id))).toBeNull();
    // the job is done: its token no longer reads or writes
    await expectDbError(input(s.job, s.token), /not a live signing claim/);
    await expectDbError(record(s.job, s.token, payload), /not a live signing claim/);
  });

  it("refuses bytes that are not the builder's content, or not under a usable key", async () => {
    const [a] = await w.pair();
    const s = await signable(a);
    const p = (await input(s.job, s.token)) ?? {};
    const good = await bytesOf(p);
    await expectDbError(
      record(s.job, s.token, await bytesOf({ ...p, verdict: "NOT_FOUND" })),
      /receipt_content_changed/,
    );
    await expectDbError(
      record(s.job, s.token, await bytesOf({ ...p, tier: "full" })),
      /receipt_content_changed/,
    );
    await expectDbError(
      record(s.job, s.token, await bytesOf({ ...p, cost: "1" })),
      /receipt_content_changed/,
    );
    await expectDbError(
      record(s.job, s.token, await bytesOf(p, "https://other.test")),
      /receipt_key_unusable/,
    );
    await expectDbError(record(s.job, s.token, good, kids["revoked"]), /receipt_key_unusable/);
    await expectDbError(record(s.job, s.token, good, kids["other"]), /receipt_key_unusable/);
    await expectDbError(record(s.job, s.token, good, "lr-202612-00000000"), /receipt_key_unusable/);
    await expectDbError(record(s.job, s.token, good.replace("{", "{ ")), /malformed input/); // not JCS
    await expectDbError(
      record(s.job, s.token, await bytesOf({ ...p, rechecks_of: 1 })),
      /malformed input/,
    ); // a number
    await expectDbError(record(s.job, s.token, good.replace('"tier":"lite"', '"tier":"lite","tier":"lite"')), /malformed input/); // prettier-ignore
    await expectDbError(record(s.job, s.token, good.replace("notion.create_page", "notion.create_pagé")), /malformed input/); // prettier-ignore
    await expectDbError(
      queryRows(
        pgx.worker,
        sql`select record_verification_signature(${s.job}::uuid, ${s.token}::uuid, convert_to(${good}, 'UTF8'),
              sha256('x'::bytea), ${kids["live"]}, decode(repeat('22', 64), 'hex'))`,
      ),
      /malformed input/,
    );
    expect(await jobStatus(s.job)).toBe("claimed"); // nothing stored, the claim is still live
    await record(s.job, s.token, good);
  });

  it("only the holder of a live claim of that job reads or writes; no tenant role calls either", async () => {
    const [a, b] = await w.pair();
    const sa = await signable(a);
    const sb = await signable(b);
    await expectDbError(input(sa.job, sb.token), /not a live signing claim/);
    await expectDbError(input(sa.job, randomUUID()), /not a live signing claim/);
    const payloadA = await bytesOf((await input(sa.job, sa.token)) ?? {});
    await expectDbError(record(sb.job, sb.token, payloadA), /receipt_content_changed/); // A's bytes on B's job
    for (const stmt of [
      sql`select verification_sign_input(${sa.job}::uuid, ${sa.token}::uuid)`,
      sql`select record_verification_signature(${sa.job}::uuid, ${sa.token}::uuid, convert_to(${payloadA}, 'UTF8'),
            sha256(convert_to(${payloadA}, 'UTF8')), ${kids["live"]}, decode(repeat('22', 64), 'hex'))`,
      sql`select end_verification_sign_job(${sa.job}::uuid, ${sa.token}::uuid)`,
      sql`select verification_payload_core(${sa.id}::uuid)`,
    ]) {
      await expectDbError(
        withOrg(pgx.app, a.org, (tx) => queryRows(tx, stmt)),
        /permission denied/,
      );
    }
    await expectDbError(
      queryRows(pgx.worker, sql`select verification_payload_core(${sa.id}::uuid)`),
      /permission denied/,
    );
    expect(await jobStatus(sa.job)).toBe("claimed");
  });

  it("an erased org is refused by both; the holder ends its job without a signature", async () => {
    const [a, b] = await w.pair();
    const sa = await signable(a);
    const sb = await signable(b);
    const payloadA = await bytesOf((await input(sa.job, sa.token)) ?? {});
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
    await expectDbError(input(sa.job, sa.token), /receipt_org_erased/);
    await expectDbError(record(sa.job, sa.token, payloadA), /receipt_org_erased/);
    const [ended] = await queryRows<{ ok: boolean }>(
      pgx.worker,
      sql`select end_verification_sign_job(${sa.job}::uuid, ${sa.token}::uuid) as ok`,
    );
    expect(ended?.ok).toBe(true);
    expect(await jobStatus(sa.job)).toBe("cancelled");
    expect(await queryRows(pgx.admin, sql`select 1 from verification_signatures where verification_id = ${sa.id}::uuid`)).toEqual([]); // prettier-ignore
    // B is untouched
    await record(sb.job, sb.token, await bytesOf((await input(sb.job, sb.token)) ?? {}));
    expect(await jobStatus(sb.job)).toBe("done");
  });

  it("a verdict without an object binds sha256('<provider>:') and is never VERIFIED or MISMATCH", async () => {
    const [a] = await w.pair();
    const decide = async (verdict: string) => {
      const { id } = await w.create(a);
      // a call that named no object (the fixture always names one): object_id cleared before the read
      await pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`update verifications set object_id = null where id = ${id}::uuid`);
      });
      const job = (await w.claim()).find((r) => r.verification_id === id);
      const reads = [
        verdict === "NOT_FOUND"
          ? read("page_found", "fail", "2026-12-24T12:00:03.120Z")
          : read("title", "fail", "2026-12-24T12:00:03.120Z"),
      ];
      await queryRows(
        pgx.worker,
        sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
              ${JSON.stringify(reads)}::jsonb, ${verdict}, ${verdict === "NOT_FOUND" ? "page_not_found" : "title"},
              ${verdict === "MISMATCH" ? "title" : null}, null, null)`,
      );
      const [s] = await queryRows<{ job_id: string; claim_token: string }>(
        pgx.worker,
        sql`select job_id, claim_token from claim_verification_sign_job(100, 60) where verification_id = ${id}::uuid`,
      );
      return { job: s?.job_id ?? "", token: s?.claim_token ?? "" };
    };
    const nf = await decide("NOT_FOUND");
    const p = await input(nf.job, nf.token);
    expect(p?.["object_sha256"]).toBe(sha("notion:"));
    await record(nf.job, nf.token, await bytesOf(p ?? {}));
    const mm = await decide("MISMATCH");
    await expectDbError(
      input(mm.job, mm.token),
      /verification_unsignable: a MISMATCH verification without an object/,
    );
    expect(await end(mm.job, mm.token)).toBe(true); // unsignable: the holder ends it
    expect(await jobStatus(mm.job)).toBe("cancelled");
  });

  it("a signable job is not ended; a stored signature (LRR01) ends it; a stale claim's call is a no-op", async () => {
    const [a, b] = await w.pair();
    const s = await signable(a);
    const sb = await signable(b);
    await expectDbError(end(s.job, s.token), /still signable, not ended/);
    expect(await jobStatus(s.job)).toBe("claimed");
    expect(await end(s.job, randomUUID())).toBe(false);
    const good = await bytesOf((await input(s.job, s.token)) ?? {});
    // a signature stored under this key (by the owner, as an earlier commit lost on the way would be)
    await queryRows(
      pgx.admin,
      sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature)
          values (gen_random_uuid(), ${a.org}::uuid, ${s.id}::uuid, ${kids["live"]}, convert_to(${good}, 'UTF8'),
                  sha256(convert_to(${good}, 'UTF8')), decode(repeat('22', 64), 'hex'))`,
    );
    await expectDbError(record(s.job, s.token, good), /receipt_already_signed/);
    expect(await end(s.job, s.token)).toBe(true);
    expect(await jobStatus(s.job)).toBe("done"); // it ended signed
    expect(await jobStatus(sb.job)).toBe("claimed"); // B untouched
  });

  it("refuses a key not yet active, a signature not of 64 bytes, no kid, and a lapsed claim", async () => {
    const [a] = await w.pair();
    const s = await signable(a);
    const good = await bytesOf((await input(s.job, s.token)) ?? {});
    await expectDbError(record(s.job, s.token, good, kids["future"]), /receipt_key_unusable/);
    const raw = (sig: string, kid: string | null) =>
      queryRows(
        pgx.worker,
        sql`select record_verification_signature(${s.job}::uuid, ${s.token}::uuid, convert_to(${good}, 'UTF8'),
              sha256(convert_to(${good}, 'UTF8')), ${kid}, decode(${sig}, 'hex'))`,
      );
    await expectDbError(raw("22".repeat(63), kids["live"] ?? ""), /malformed input/);
    await expectDbError(raw("22".repeat(65), kids["live"] ?? ""), /malformed input/);
    await expectDbError(raw("22".repeat(64), null), /malformed input/);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`update verification_sign_jobs set lease_until = now() - interval '1 second' where id = ${s.job}::uuid`,
      );
    });
    await expectDbError(record(s.job, s.token, good), /not a live signing claim/);
    expect(await end(s.job, s.token)).toBe(false);
    expect(await queryRows(pgx.admin, sql`select 1 from verification_signatures where verification_id = ${s.id}::uuid`)).toEqual([]); // prettier-ignore
  });

  it("a given-up verification signs with no checks and no match; VERIFIED without an object is unsignable", async () => {
    const [a] = await w.pair();
    const { id } = await w.create(a);
    for (let i = 0; i < 5; i++) {
      await w.claim();
      await w.expire(id);
    }
    await w.claim(); // the sixth claim gives up
    const [g] = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_verification_sign_job(100, 60) where verification_id = ${id}::uuid`,
    );
    const p = await input(g?.job_id ?? "", g?.claim_token ?? "");
    expect(p).toMatchObject({ checks: [], matched_by: null, object_sha256: sha("notion:obj-1") });
    expect(p?.["verdict"]).not.toBe("VERIFIED");
    await record(g?.job_id ?? "", g?.claim_token ?? "", await bytesOf(p ?? {}));

    const { id: v2 } = await w.create(a);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update verifications set object_id = null where id = ${v2}::uuid`);
    });
    const job = (await w.claim()).find((r) => r.verification_id === v2);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
            ${JSON.stringify([read("title", "pass", "2026-12-24T12:00:03.120Z")])}::jsonb, 'VERIFIED', null, null,
            'search', null)`,
    );
    const [j2] = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_verification_sign_job(100, 60) where verification_id = ${v2}::uuid`,
    );
    await expectDbError(
      input(j2?.job_id ?? "", j2?.claim_token ?? ""),
      /verification_unsignable: a VERIFIED/,
    );
    expect(await end(j2?.job_id ?? "", j2?.claim_token ?? "")).toBe(true);
  });

  it("a payload over its size is unsignable and ends", async () => {
    const [a] = await w.pair();
    const s = await signable(a, "NOT_FOUND", [
      read("page_found", "fail", "2026-12-24T12:00:03.120Z"),
    ]);
    // more reads written straight to the table (the read function takes at most 32 checks a job; four jobs reach this size)
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into verification_checks (id, org_id, verification_id, job_id, "check", result, code, evidence, checked_at, recorded_at)
            select gen_random_uuid(), c.org_id, c.verification_id, c.job_id,
                   'check_' || lpad(i::text, 3, '0') || '_' || repeat('x', 54), 'pass', null, '{}'::jsonb, now(), now()
              from verification_checks c, generate_series(1, 128) i
             where c.verification_id = ${s.id}::uuid`,
      );
    });
    await expectDbError(
      input(s.job, s.token),
      /verification_unsignable: the payload is over its size/,
    );
    expect(await end(s.job, s.token)).toBe(true);
  });

  it("a VERIFIED verification without matched_by is unsignable and ends", async () => {
    const [a, b] = await w.pair();
    const s = await signable(a);
    const sb = await signable(b);
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(sql`update verifications set matched_by = null where id = ${s.id}::uuid`);
    });
    await expectDbError(
      input(s.job, s.token),
      /verification_unsignable: a VERIFIED verification without matched_by/,
    );
    expect(await end(s.job, s.token)).toBe(true);
    expect(await jobStatus(s.job)).toBe("cancelled");
    await expectDbError(end(sb.job, sb.token), /still signable/); // B is signable
  });
});

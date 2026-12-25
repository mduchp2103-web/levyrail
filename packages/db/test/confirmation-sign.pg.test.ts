// REAL POSTGRES: the signature of a confirmation (ADR-034 §3.3): its queue, its builder, its writer and
// its erasure. Two agencies with a client org each. One job is queued with each row, in its transaction;
// the builder gives exactly the ten keys of the schema without iss; the writer stores only those bytes,
// under an active key; no tenant role writes any of it.
import { createHash, randomUUID } from "node:crypto";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type ConfirmationReceiptKind, confirmReceiptAsAgency, withOrg } from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const ISS = "https://levyrail.test";

describePg("a confirmation's signature (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  const kids = { second: "", other: "", future: "", revoked: "" };

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Cg");
    for (const [name, byte, iss, later] of [
      ["second", "12", ISS, true],
      ["other", "13", "https://other.test", false],
      ["future", "14", ISS, true],
      ["revoked", "15", ISS, true],
    ] as const) {
      const [k] = await queryRows<{ kid: string }>(
        pgx.admin,
        sql`select (add_receipt_signing_key('lr-202612-' || left(encode(sha256(decode(repeat(${byte}, 32), 'hex')), 'hex'), 8),
                    decode(repeat(${byte}, 32), 'hex'), ${iss},
                    ${later ? new Date(Date.now() + 25 * 3600_000).toISOString() : null}::timestamptz)).kid`,
      );
      kids[name] = k?.kid ?? "";
    }
    // a second key of an issuer activates a day after it is added: that day is over for these two
    await w.raw(
      sql`update receipt_signing_keys set activated_at = now() - interval '1 minute' where kid in (${kids.second}, ${kids.revoked})`,
    );
    await queryRows(
      pgx.admin,
      sql`select revoke_receipt_signing_key(${kids.revoked}, 'compromised')`,
    );
  });
  afterAll(async () => {
    await pgx.close();
  });

  const agency = async (
    t: Client,
    user: string,
    kind: ConfirmationReceiptKind,
    x: string,
    withdraws: string | null = null,
  ) => {
    const r = await withOrg(pgx.app, t.org, (tx) =>
      confirmReceiptAsAgency(tx, {
        userId: user,
        kind,
        receiptId: x,
        withdraws,
      }),
    );
    if (r.outcome !== "recorded") throw new Error(r.outcome);
    return r.confirmationId;
  };
  const jobs = (confirmation: string) =>
    queryRows<{ id: string; org_id: string; status: string; lapses: number }>(
      pgx.admin,
      sql`select id, org_id, status, lapses from confirmation_sign_jobs where confirmation_id = ${confirmation}::uuid`,
    );
  /** Claims the job of this row only: the other due jobs are put off meanwhile. */
  const claim = async (confirmation: string) => {
    const others = (by: SQL) =>
      w.raw(sql`update confirmation_sign_jobs set run_after = run_after + ${by}
                 where status = 'queued' and confirmation_id <> ${confirmation}::uuid`);
    await others(sql`interval '7 days'`);
    const got = await queryRows<{ job: string; token: string; confirmation: string }>(
      pgx.worker,
      sql`select job_id as job, claim_token as token, confirmation_id as confirmation
            from claim_confirmation_sign_job(100, 60)`,
    );
    await others(sql`interval '-7 days'`);
    expect(got.filter((x) => x.confirmation !== confirmation)).toEqual([]);
    return got[0] ?? null;
  };
  const claimed = async (confirmation: string) => {
    const j = await claim(confirmation);
    if (j === null) throw new Error("no job to claim");
    return j;
  };
  type Job = { job: string; token: string };
  const call = <T>(q: SQL) => queryRows<{ r: T }>(pgx.worker, q).then((x) => x[0]?.r);
  const input = (j: Job) =>
    call<Record<string, unknown>>(
      sql`select confirmation_sign_input(${j.job}::uuid, ${j.token}::uuid) as r`,
    );
  const end = (j: Job) =>
    call<boolean>(sql`select end_confirmation_sign_job(${j.job}::uuid, ${j.token}::uuid) as r`);
  const release = (j: Job, s = 1) =>
    call<boolean>(
      sql`select release_confirmation_sign_job(${j.job}::uuid, ${j.token}::uuid, ${s}::integer) as r`,
    );
  const jcs = (p: Record<string, unknown> | undefined, iss: unknown = ISS) =>
    queryRows<{ t: string }>(
      pgx.admin,
      sql`select receipt_jcs(${JSON.stringify({ ...p, iss })}::jsonb) as t`,
    ).then((r) => r[0]?.t ?? "");
  const record = (j: Job, payload: string, kid = w.kid, signature = "22".repeat(64)) =>
    queryRows(
      pgx.worker,
      sql`select record_confirmation_signature(${j.job}::uuid, ${j.token}::uuid, convert_to(${payload}, 'UTF8'),
            sha256(convert_to(${payload}, 'UTF8')), ${kid}, decode(${signature}, 'hex'))`,
    );
  const agencies = async () => {
    const [A, B] = await w.clients();
    return { A, B, a: await w.agent(A), b: await w.agent(B) };
  };

  it("each confirmation and withdrawal queues one job, in its transaction, in its own org", async () => {
    const { A, B, a, b } = await agencies();
    for (const [t, user] of [
      [A, a],
      [B, b],
    ] as const) {
      const x = await w.verification(t);
      const c = await agency(t, user, "verification", x);
      const back = await agency(t, user, "verification", x, c);
      for (const id of [c, back])
        expect(await jobs(id)).toMatchObject([{ org_id: t.org, status: "queued", lapses: 0 }]);
    }
    const x = await w.verification(A);
    let id = "";
    await expect(
      withOrg(pgx.app, A.org, async (tx) => {
        const r = await confirmReceiptAsAgency(tx, {
          userId: a,
          kind: "verification",
          receiptId: x,
          withdraws: null,
        });
        id = r.outcome === "recorded" ? r.confirmationId : "";
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(id).not.toBe("");
    expect(await jobs(id)).toEqual([]);
  });

  it("the builder gives exactly the ten keys of the schema, for each side, kind and a withdrawal", async () => {
    const { A, a } = await agencies();
    const sha = async (x: string) =>
      (
        await queryRows<{ h: string }>(
          pgx.admin,
          sql`select encode(payload_sha256, 'hex') as h from receipt_signatures where action_id = ${x}::uuid
              union all select encode(payload_sha256, 'hex') from verification_signatures where verification_id = ${x}::uuid`,
        )
      )[0]?.h;
    const at = async (id: string) =>
      (
        await queryRows<{ t: string }>(
          pgx.admin,
          sql`select to_char(confirmed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as t
                from receipt_confirmations where id = ${id}::uuid`,
        )
      )[0]?.t;
    const x = await w.action(A);
    const v = await w.verification(A);
    const c = await agency(A, a, "action", x);
    const back = await agency(A, a, "action", x, c);
    await w.address(A, await w.agent(A, "admin"));
    const [q] = await withOrg(pgx.app, A.org, (tx) =>
      queryRows<{ id: string }>(
        tx,
        sql`select request_id as id from request_client_confirmation(${a}::uuid, 'verification', ${v}::uuid)`,
      ),
    );
    const client = await w.clientRow(q?.id ?? "");
    const base = { schema: "levyrail.confirmation.v1", receipt_version: 1 };
    const action = {
      ...base,
      receipt_kind: "action",
      receipt_id: x,
      receipt_payload_sha256: await sha(x),
      as: "agency",
      channel: "session",
    };
    for (const [id, want] of [
      [c, { ...action, withdraws: null }],
      [back, { ...action, withdraws: c }],
      [
        client,
        {
          ...base,
          receipt_kind: "verification",
          receipt_id: v,
          receipt_payload_sha256: await sha(v),
          as: "client",
          channel: "email_link",
          withdraws: null,
        },
      ],
    ] as const)
      expect(await input(await claimed(id))).toEqual({
        ...want,
        confirmation_id: id,
        confirmed_at: await at(id),
      });
  });

  it("stores exactly the signed bytes once per key and ends the job; each org reads only its own", async () => {
    const { A, B, a } = await agencies();
    const id = await agency(A, a, "verification", await w.verification(A));
    const j = await claimed(id);
    const payload = await jcs(await input(j));
    await record(j, payload);
    expect(await jobs(id)).toMatchObject([{ status: "done" }]);
    const read = (t: Client) =>
      withOrg(pgx.app, t.org, (tx) =>
        queryRows(
          tx,
          sql`select convert_from(payload, 'UTF8') as p, encode(payload_sha256, 'hex') as h, kid,
                                 signed_at > now() - interval '1 minute' as fresh
                            from confirmation_signatures where confirmation_id = ${id}::uuid`,
        ),
      );
    expect(await read(A)).toEqual([
      {
        p: payload,
        h: createHash("sha256").update(payload).digest("hex"),
        kid: w.kid,
        fresh: true,
      },
    ]);
    expect(await read(B)).toEqual([]);
    // a second job of the same row, as a re-signing makes: refused under the same key, taken under another
    await queryRows(
      pgx.admin,
      sql`insert into confirmation_sign_jobs (id, org_id, confirmation_id, run_after, created_at)
                                   values (gen_random_uuid(), ${A.org}::uuid, ${id}::uuid, now(), now())`,
    );
    const again = await claimed(id);
    await expectDbError(record(again, payload), /receipt_already_signed/);
    await record(again, payload, kids.second);
    expect(await read(A)).toHaveLength(2);
  });

  it("refuses other bytes, an unusable key and a wrong signature length, and stores nothing", async () => {
    const { A, a } = await agencies();
    const id = await agency(A, a, "verification", await w.verification(A));
    const j = await claimed(id);
    const p = await input(j);
    const good = await jcs(p);
    const changed = /receipt_content_changed/;
    const malformed = /malformed input/;
    for (const [bytes, why] of [
      [await jcs({ ...p, as: "client" }), changed],
      [await jcs({ ...p, receipt_version: 2 }), changed],
      [await jcs({ ...p, receipt_version: "1" }), changed],
      [await jcs({ ...p, email: "a@example.test" }), changed],
      [good.replace('"receipt_version":1', '"receipt_version":1.0'), changed],
      [good.replace('"receipt_version":1', '"receipt_version":1e0'), malformed],
      [good.replace("{", "{ "), malformed],
      [good.replace("{", '{"as":"agency",'), malformed],
      [await jcs(p, 1), malformed],
      [await jcs(p, null), malformed],
      ["[]", malformed],
      ["{", malformed],
    ] as const)
      await expectDbError(record(j, bytes), why);
    const unusable = /receipt_key_unusable/;
    for (const kid of [kids.other, kids.future, kids.revoked, "lr-202612-00000000"])
      await expectDbError(record(j, good, kid), unusable);
    await expectDbError(record(j, await jcs(p, "https://other.test")), unusable);
    await expectDbError(record(j, good, w.kid, "22".repeat(63)), malformed);
    expect(await jobs(id)).toMatchObject([{ status: "claimed" }]);
    await record(j, good);
  });

  it("only the live claim of that job signs, waits or ends; a job that can be signed is not ended", async () => {
    const { A, B, a, b } = await agencies();
    const id = await agency(A, a, "verification", await w.verification(A));
    const other = await agency(B, b, "verification", await w.verification(B));
    const j = await claimed(id);
    const payload = await jcs(await input(j));
    const no = /not a live signing claim/;
    // the other org's job, claimed too, never takes this row's bytes
    await w.raw(
      sql`update confirmation_sign_jobs set status = 'queued', lease_until = null, claim_token = null where confirmation_id = ${other}::uuid`,
    );
    await expectDbError(record(await claimed(other), payload), /receipt_content_changed/);
    for (const bad of [
      { ...j, token: randomUUID() },
      { ...j, job: randomUUID() },
    ]) {
      await expectDbError(input(bad), no);
      await expectDbError(record(bad, payload), no);
      expect(await end(bad)).toBe(false);
      expect(await release(bad)).toBe(false);
    }
    await expectDbError(end(j), /still signable/);
    expect(await release(j, 3600)).toBe(true);
    expect(await claim(id)).toBeNull();
    await w.raw(
      sql`update confirmation_sign_jobs set run_after = now() where confirmation_id = ${id}::uuid`,
    );
    const k = await claimed(id);
    expect(k.token).not.toBe(j.token);
    await expectDbError(record(j, payload), no);
    // a lease that ran out is a lapse; the tenth ends the job
    await w.raw(
      sql`update confirmation_sign_jobs set lease_until = now() - interval '1 second' where id = ${k.job}::uuid`,
    );
    await expectDbError(input(k), no);
    const l = await claimed(id);
    expect(await jobs(id)).toMatchObject([{ status: "claimed", lapses: 1 }]);
    await w.raw(
      sql`update confirmation_sign_jobs set lease_until = now() - interval '1 second', lapses = 9, claims = 12 where id = ${l.job}::uuid`,
    );
    expect(await claim(id)).toBeNull();
    expect(await jobs(id)).toMatchObject([{ status: "cancelled", lapses: 10 }]);
  });

  it("the erasure deletes the org's signatures only, and nothing is signed for it afterwards", async () => {
    const { A, B, a, b } = await agencies();
    const sign = async (t: Client, user: string) => {
      const id = await agency(t, user, "verification", await w.verification(t));
      const j = await claimed(id);
      const payload = await jcs(await input(j));
      await record(j, payload);
      return id;
    };
    await sign(A, a);
    await sign(B, b);
    const open = await agency(A, a, "verification", await w.verification(A));
    const live = await agency(A, a, "verification", await w.verification(A));
    const j = await claimed(live);
    const payload = await jcs(await input(j));
    const count = async (t: Client) =>
      (
        await queryRows<{ n: number }>(
          pgx.admin,
          sql`select count(*)::int as n from confirmation_signatures where org_id = ${t.org}::uuid`,
        )
      )[0]?.n;
    const erase = (org: string) =>
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.erasure', 'on', true)`);
        return queryRows<{ c: Record<string, number> }>(
          tx,
          sql`select confirmation_erase(array[${org}::uuid]) as c`,
        );
      });
    // not before the org is marked, even with the erasure's switch on: this table by itself
    await expectDbError(
      pgx.admin.transaction(async (tx) => {
        await tx.execute(sql`select set_config('levyrail.erasure', 'on', true)`);
        await queryRows(tx, sql`delete from confirmation_signatures where org_id = ${A.org}::uuid`);
      }),
      /confirmation_signatures is append-only/,
    );
    await w.markErased(A.org);
    await expectDbError(
      queryRows(pgx.admin, sql`delete from confirmation_signatures where org_id = ${A.org}::uuid`),
      /append-only/,
    );
    expect((await erase(A.org))[0]?.c).toMatchObject({ confirmation_signatures_deleted: 1 });
    expect([await count(A), await count(B)]).toEqual([0, 1]);
    await expectDbError(input(j), /receipt_org_erased/);
    await expectDbError(record(j, payload), /receipt_org_erased/);
    expect(await end(j)).toBe(true);
    expect(await claim(open)).toBeNull();
    for (const id of [live, open]) expect(await jobs(id)).toMatchObject([{ status: "cancelled" }]);
  });

  it("no tenant role writes a signature or touches the queue; the store is append-only", async () => {
    const { A, B, a } = await agencies();
    const id = await agency(A, a, "verification", await w.verification(A));
    const j = await claimed(id);
    const row = (
      org: string,
    ) => sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature)
      values (gen_random_uuid(), ${org}::uuid, ${id}::uuid, ${w.kid}, '\\x7b7d', sha256('\\x7b7d'), decode(repeat('22', 64), 'hex'))`;
    for (const db of [pgx.app, pgx.worker]) {
      const run = (q: SQL) => withOrg(db, A.org, (tx) => queryRows(tx, q));
      await expectDbError(run(row(A.org)), /permission denied/);
      await expectDbError(run(sql`select 1 from confirmation_sign_jobs`), /permission denied/);
    }
    for (const q of [
      sql`select * from claim_confirmation_sign_job(1, 60)`,
      sql`select confirmation_sign_input(${j.job}::uuid, ${j.token}::uuid)`,
      sql`select record_confirmation_signature(${j.job}::uuid, ${j.token}::uuid, null, null, null, null)`,
      sql`select release_confirmation_sign_job(${j.job}::uuid, ${j.token}::uuid, 1)`,
      sql`select end_confirmation_sign_job(${j.job}::uuid, ${j.token}::uuid)`,
    ])
      await expectDbError(queryRows(pgx.app, q), /permission denied/);
    await expectDbError(queryRows(pgx.admin, row(B.org)), /organization|same org|cross/i);
    // a row with no open job, so that nothing but the tenant check can refuse this one
    const done = await agency(A, a, "verification", await w.verification(A));
    await w.raw(sql`delete from confirmation_sign_jobs where confirmation_id = ${done}::uuid`);
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`insert into confirmation_sign_jobs (id, org_id, confirmation_id, run_after, created_at)
            values (gen_random_uuid(), ${B.org}::uuid, ${done}::uuid, now(), now())`,
      ),
      /organization|same org|cross/i,
    );
    await queryRows(pgx.admin, row(A.org));
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update confirmation_signatures set kid = kid where confirmation_id = ${id}::uuid`,
      ),
      /append-only/,
    );
    await expectDbError(queryRows(pgx.admin, sql`truncate confirmation_signatures`), /append-only/);
    await expectDbError(
      queryRows(pgx.admin, sql`delete from confirmation_sign_jobs`),
      /never deleted/,
    );
    await expectDbError(
      queryRows(
        pgx.admin,
        sql`update confirmation_sign_jobs set confirmation_id = gen_random_uuid() where id = ${j.job}::uuid`,
      ),
      /keeps its confirmation/,
    );
  });
});

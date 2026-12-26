// REAL POSTGRES: signing confirmations again after a key was revoked (ADR-034 §3.3, ADR-018a §2.7; audit
// finding A14-1). Two agencies with a client org each. A confirmation signed only by revoked keys gets one
// new job; no other does; and a job is done only with a signature by a key that is not revoked.
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { confirmReceiptAsAgency, withOrg } from "../src/index.js";
import { type Client, confirmationWorld } from "./confirmation-fixtures.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";

const ISS = "https://levyrail.test";
type Job = { id: string; status: string; job: string; token: string };

describePg("a confirmation is signed again after a revocation (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: Awaited<ReturnType<typeof confirmationWorld>>;
  let A: Client, B: Client, a: string, b: string;
  /** Verified receipts signed before the world's own key is revoked: one for each confirmation. */
  const receipts = new Map<string, string[]>();

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = await confirmationWorld(pgx, "Cr");
    [A, B] = await w.clients();
    [a, b] = [await w.agent(A), await w.agent(B)];
    for (const t of [A, B]) {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) ids.push(await w.verification(t));
      receipts.set(t.org, ids);
    }
  });
  afterAll(async () => {
    await pgx.close();
  });

  const admin = <T extends Record<string, unknown>>(q: SQL) => queryRows<T>(pgx.admin, q);
  /** A new active key: a second one of an issuer waits a day, which is over for this one. */
  const addKey = async (byte: string): Promise<string> => {
    const [k] = await admin<{ kid: string }>(
      sql`select (add_receipt_signing_key('lr-202612-' || left(encode(sha256(decode(repeat(${byte}, 32), 'hex')), 'hex'), 8),
            decode(repeat(${byte}, 32), 'hex'), ${ISS}, now() + interval '25 hours')).kid`,
    );
    const kid = k?.kid ?? "";
    await w.raw(
      sql`update receipt_signing_keys set activated_at = now() - interval '1 minute' where kid = ${kid}`,
    );
    return kid;
  };
  const revoke = (kid: string) =>
    admin(sql`select revoke_receipt_signing_key(${kid}, 'compromised')`);
  const confirm = async (t: Client, user: string): Promise<string> => {
    const receiptId = receipts.get(t.org)?.pop();
    if (receiptId === undefined) throw new Error("no receipt left");
    const r = await withOrg(pgx.app, t.org, (tx) =>
      confirmReceiptAsAgency(tx, {
        userId: user,
        kind: "verification",
        receiptId,
        withdraws: null,
      }),
    );
    if (r.outcome !== "recorded") throw new Error(r.outcome);
    return r.confirmationId;
  };
  /** Claims the job of this confirmation; the others that were due go back. */
  const claim = async (confirmation: string): Promise<Job> => {
    const got = await queryRows<Job>(
      pgx.worker,
      sql`select confirmation_id as id, job_id as job, claim_token as token from claim_confirmation_sign_job(100, 60)`,
    );
    const j = got.find((x) => x.id === confirmation);
    if (j === undefined) throw new Error("no job to claim");
    await w.raw(sql`update confirmation_sign_jobs set status = 'queued', lease_until = null, claim_token = null
                     where status = 'claimed' and id <> ${j.job}::uuid`);
    return j;
  };
  const sign = async (confirmation: string, kid: string) => {
    const j = await claim(confirmation);
    const [i] = await queryRows<{ p: object }>(
      pgx.worker,
      sql`select confirmation_sign_input(${j.job}::uuid, ${j.token}::uuid) as p`,
    );
    const [c] = await admin<{ t: string }>(
      sql`select receipt_jcs(${JSON.stringify({ ...i?.p, iss: ISS })}::jsonb) as t`,
    );
    await queryRows(
      pgx.worker,
      sql`select record_confirmation_signature(${j.job}::uuid, ${j.token}::uuid, convert_to(${c?.t ?? ""}, 'UTF8'),
            sha256(convert_to(${c?.t ?? ""}, 'UTF8')), ${kid}, decode(repeat('22', 64), 'hex'))`,
    );
  };
  const queue = async (limit = 500) =>
    (await admin<{ n: number }>(sql`select queue_confirmation_resign(${limit}) as n`))[0]?.n;
  const statuses = async (confirmation: string) =>
    (
      await admin<{ status: string; org_id: string }>(
        sql`select status, org_id from confirmation_sign_jobs where confirmation_id = ${confirmation}::uuid order by created_at, id`,
      )
    ).map((r) => r.status);
  const signatures = (confirmation: string) =>
    admin<{ kid: string; payload: string }>(
      sql`select kid, encode(payload, 'hex') as payload from confirmation_signatures
           where confirmation_id = ${confirmation}::uuid order by signed_at, id`,
    );

  it("queues each confirmation signed only by revoked keys once, in batches, and it is signed again over the same bytes", async () => {
    const x = await confirm(A, a);
    const y = await confirm(B, b);
    const kept = await confirm(B, b);
    const open = await confirm(A, a);
    const second = await addKey("31");
    await sign(x, w.kid);
    await sign(y, w.kid);
    await sign(kept, second);
    expect(await queue()).toBe(0); // no key is revoked yet
    await revoke(w.kid);

    expect(await queue(1)).toBe(1);
    expect(await queue(1)).toBe(1);
    expect(await queue(1)).toBe(0); // both have an open job
    for (const id of [x, y]) expect(await statuses(id)).toEqual(["done", "queued"]);
    expect(await statuses(kept)).toEqual(["done"]);
    expect(await statuses(open)).toEqual(["queued"]); // never signed: its own first job stands
    const orgs = await admin<{ c: string; o: string }>(
      sql`select confirmation_id as c, org_id as o from confirmation_sign_jobs where status = 'queued' and confirmation_id in (${x}::uuid, ${y}::uuid)`,
    );
    expect(new Map(orgs.map((r) => [r.c, r.o]))).toEqual(new Map([[x, A.org], [y, B.org]])); // prettier-ignore

    for (const id of [x, y]) {
      await sign(id, second);
      const s = await signatures(id);
      expect(s.map((r) => r.kid)).toEqual([w.kid, second]);
      expect(s[1]?.payload).toBe(s[0]?.payload);
      expect(await statuses(id)).toEqual(["done", "done"]);
    }
    expect(await queue()).toBe(0);
  });

  it("a revoked key's signature alone ends no job, neither by the function nor in the table", async () => {
    const [first, next] = [await addKey("32"), await addKey("33")];
    const x = await confirm(A, a);
    await sign(x, first);
    await revoke(first);
    expect(await queue()).toBe(1);
    const j = await claim(x);
    const end = () =>
      queryRows<{ r: boolean }>(
        pgx.worker,
        sql`select end_confirmation_sign_job(${j.job}::uuid, ${j.token}::uuid) as r`,
      );
    await expectDbError(end(), /still signable, not ended/);
    await expectDbError(
      admin(
        sql`update confirmation_sign_jobs set status = 'done', lease_until = null, claim_token = null where id = ${j.job}::uuid`,
      ),
      /done only once its confirmation is signed/,
    );
    expect(await statuses(x)).toEqual(["done", "claimed"]);
    // the worker lets it go, as when no key is active, and takes it again with the next key
    await w.raw(
      sql`update confirmation_sign_jobs set status = 'queued', lease_until = null, claim_token = null where id = ${j.job}::uuid`,
    );
    await sign(x, next);
    expect(await statuses(x)).toEqual(["done", "done"]);
  });

  it("does not repeat a job that ended without a signature, until a later revocation; never one with a good signature, or an erased org's", async () => {
    const [first, next] = [await addKey("34"), await addKey("35")];
    const [x, both, gone] = [await confirm(A, a), await confirm(A, a), await confirm(B, b)];
    for (const id of [x, both, gone]) await sign(id, first);
    /** Setup: the same bytes under a second key, without a job. */
    const alsoSigned = (id: string) =>
      w.raw(sql`insert into confirmation_signatures (id, org_id, confirmation_id, kid, payload, payload_sha256, signature)
        select gen_random_uuid(), org_id, confirmation_id, ${next}, payload, payload_sha256, signature
          from confirmation_signatures where confirmation_id = ${id}::uuid`);
    await alsoSigned(both);
    await revoke(first);
    await w.markErased(B.org);
    expect(await queue()).toBe(1);
    for (const id of [both, gone]) expect(await statuses(id)).toEqual(["done"]);
    await w.raw(sql`update confirmation_sign_jobs set status = 'cancelled' where confirmation_id = ${x}::uuid and status = 'queued'`); // prettier-ignore
    expect(await queue()).toBe(0);
    // the second key is revoked as well: a revocation after the job that ended, so both are due
    await alsoSigned(x);
    await revoke(next);
    expect(await queue()).toBe(2);
    expect(await statuses(x)).toEqual(["done", "cancelled", "queued"]);
    expect(await statuses(both)).toEqual(["done", "queued"]);
  });

  it("is the owner's only, at READ COMMITTED, with a limit of 1 to 10000", async () => {
    for (const db of [pgx.app, pgx.worker])
      await expectDbError(queryRows(db, sql`select queue_confirmation_resign(1)`), /permission denied/); // prettier-ignore
    for (const n of [0, 10001, null])
      await expectDbError(admin(sql`select queue_confirmation_resign(${n}::integer)`), /limit must be 1 to 10000/); // prettier-ignore
    await expectDbError(
      pgx.admin.transaction((tx) => queryRows(tx, sql`select queue_confirmation_resign(1)`), {
        isolationLevel: "repeatable read",
      }),
      /READ COMMITTED/,
    );
  });
});

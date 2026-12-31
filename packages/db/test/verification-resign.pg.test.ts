// REAL POSTGRES: migration 0206, re-signing verification receipts after a revocation (ADR-018a §2.5,
// §2.7; A14-1). queue_verification_resign, run by the ops script as the table owner, queues a
// sign job for each verification signed only by revoked keys; the worker's claim, input and writer
// (0162, 0163) sign it under the active key; "done" asks for a signature by a key that is not
// revoked. Every case makes its own two tenants (A, B), each with its own site, agent, user and keys.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

interface Key {
  kid: string;
  iss: string;
  priv: KeyObject;
}
interface Claim {
  job_id: string;
  claim_token: string;
}
const mint = () => randomBytes(16).toString("base64url");
const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");
const pass = (check: string) => ({
  check,
  result: "pass",
  code: null,
  evidence: { title_sha256: "x" },
  checked_at: "2026-12-24T12:00:03.120Z",
});

describePg("queue_verification_resign (0206, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let w: ReturnType<typeof verificationWorld>;
  let n = 0;

  /**
   * A real Ed25519 key, active now: of its own issuer, or of `sameIssuerAs`'s issuer, the replacement
   * a re-sign needs (ADR-018a §2.7; active at once only when every other key of that issuer is
   * revoked, 0114).
   */
  const addKey = async (sameIssuerAs?: Key): Promise<Key> => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
    const iss = sameIssuerAs?.iss ?? `https://resign-${String((n += 1))}.test`;
    await queryRows(pgx.admin, sql`select add_receipt_signing_key(${kid}, ${raw}, ${iss}, null)`);
    return { kid, iss, priv: privateKey };
  };
  const revoke = (k: Key) =>
    queryRows(pgx.admin, sql`select revoke_receipt_signing_key(${k.kid}, 'compromised')`);

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    w = verificationWorld(pgx, "Rs");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /**
   * The worker's claim of the open sign job of `id`. One claim takes every due job, so the claims it
   * hands out are kept until their verification is asked for.
   */
  const held = new Map<string, Claim>();
  const claimFor = async (id: string): Promise<Claim> => {
    if (!held.has(id)) {
      const rows = await queryRows<Claim & { verification_id: string }>(
        pgx.worker,
        sql`select job_id, claim_token, verification_id from claim_verification_sign_job(100, 60)`,
      );
      for (const r of rows)
        held.set(r.verification_id, { job_id: r.job_id, claim_token: r.claim_token });
    }
    const c = held.get(id);
    if (c === undefined) throw new Error(`no sign job to claim for ${id}`);
    held.delete(id);
    return c;
  };
  /** Sign what the claim's input gives with `key`, through the writer, as the worker does. */
  const signClaim = async (c: Claim, key: Key) => {
    const [p] = await queryRows<{ t: string }>(
      pgx.worker,
      sql`select verification_sign_input(${c.job_id}::uuid, ${c.claim_token}::uuid)::text as t`,
    );
    const [b] = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select receipt_jcs(${p?.t ?? ""}::jsonb || jsonb_build_object('iss', ${key.iss}::text)) as t`,
    );
    const payload = Buffer.from(b?.t ?? "", "utf8");
    const header = `{"alg":"EdDSA","kid":"${key.kid}","typ":"levyrail-verification+jws"}`;
    const signature = sign(null, Buffer.from(`${b64u(header)}.${b64u(payload)}`), key.priv);
    await queryRows(
      pgx.worker,
      sql`select record_verification_signature(${c.job_id}::uuid, ${c.claim_token}::uuid, ${payload},
            sha256(${payload}), ${key.kid}, ${signature})`,
    );
  };
  /** A VERIFIED verification of `t`, decided by the worker's function; signed with `key` unless null. */
  const decided = async (t: Org, key: Key | null) => {
    const { id } = await w.create(t);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
            ${JSON.stringify([pass("title"), pass("page_found")])}::jsonb, 'VERIFIED', null, null,
            'reported', 'page-1')`,
    );
    if (key !== null) await signClaim(await claimFor(id), key);
    return id;
  };
  /** The ops script's call: the owner, its own READ COMMITTED transaction. */
  const resign = async (limit?: number) =>
    (
      await pgx.adminPool.query<{ n: number }>(
        limit === undefined
          ? "select queue_verification_resign() as n"
          : "select queue_verification_resign($1) as n",
        limit === undefined ? [] : [limit],
      )
    ).rows[0]?.n;
  const jobsOf = (id: string) =>
    queryRows<{ status: string }>(
      pgx.admin,
      sql`select status from verification_sign_jobs where verification_id = ${id}::uuid order by created_at`,
    );
  const kidsOf = (id: string) =>
    queryRows<{ kid: string }>(
      pgx.admin,
      sql`select kid from verification_signatures where verification_id = ${id}::uuid order by signed_at`,
    );
  /** Drain every open re-sign job of the listed verifications so later cases start clean. */
  const signAll = async (ids: string[], key: Key) => {
    for (const id of ids) await signClaim(await claimFor(id), key);
  };

  it("two tenants: after a revocation, each verification signed only by that key gets one job, is signed under the active key, and the same public id reads again", async () => {
    const [a, b] = await w.pair();
    const doomed = await addKey();
    const idA = await decided(a, doomed);
    const idB = await decided(b, doomed);
    const pid = mint();
    await withOrg(app, a.org, (tx) =>
      queryRows(
        tx,
        sql`select * from set_verification_publication(${idA}::uuid, ${a.user}::uuid, true, ${pid})`,
      ),
    );
    await revoke(doomed);
    const page = () => queryRows(app, sql`select kid from public_verification(${pid})`);
    expect(await page()).toEqual([]);
    const live = await addKey(doomed);
    expect(await resign()).toBe(2);
    expect(await jobsOf(idA)).toEqual([{ status: "done" }, { status: "queued" }]);
    expect(await jobsOf(idB)).toEqual([{ status: "done" }, { status: "queued" }]);
    // a second call while the jobs are open queues nothing
    expect(await resign()).toBe(0);
    await signAll([idA, idB], live);
    expect(await kidsOf(idA)).toEqual([{ kid: doomed.kid }, { kid: live.kid }]);
    expect(await kidsOf(idB)).toEqual([{ kid: doomed.kid }, { kid: live.kid }]);
    expect(await jobsOf(idA)).toEqual([{ status: "done" }, { status: "done" }]);
    expect(await page()).toEqual([{ kid: live.kid }]);
    // converged: signed by a key that is not revoked, nothing more to queue
    expect(await resign()).toBe(0);
  });

  it("left alone: a never-signed verification, one also signed by a key that is not revoked, an erased org's", async () => {
    const [a, b] = await w.pair();
    const doomed = await addKey();
    const other = await addKey();
    const unsigned = await decided(a, null);
    const twice = await decided(a, doomed);
    const erasedOne = await decided(b, doomed);
    // a second signature of `twice` under another key, as a re-sign stores it; put in as the owner
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature, signed_at)
            select gen_random_uuid(), org_id, verification_id, ${other.kid}, payload, payload_sha256, signature,
                   signed_at + interval '1 second'
              from verification_signatures where verification_id = ${twice}::uuid and kid = ${doomed.kid}`,
      );
      await tx.execute(
        sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id)
            values (${b.org}::uuid, now(), gen_random_uuid())`,
      );
    });
    await revoke(doomed);
    expect(await resign()).toBe(0);
    expect(await jobsOf(twice)).toEqual([{ status: "done" }]);
    expect(await jobsOf(erasedOne)).toEqual([{ status: "done" }]);
    // the never-signed one keeps its own first job, untouched (open: queued, or held by a claim)
    expect((await jobsOf(unsigned)).map((j) => j.status)).toHaveLength(1);
    expect(["queued", "claimed"]).toContain((await jobsOf(unsigned))[0]?.status);
    await signAll([unsigned], other);
  });

  it("a re-sign job that ended without a usable signature is not queued again: repeated calls converge", async () => {
    const [a, b] = await w.pair();
    const doomed = await addKey();
    const id = await decided(a, doomed);
    const idB = await decided(b, doomed);
    await revoke(doomed);
    expect(await resign()).toBe(2);
    // the job of A ends unsigned (as the claim backstop or an erasure would): cancelled as the owner
    await pgx.admin.execute(
      sql`update verification_sign_jobs set status = 'cancelled' where verification_id = ${id}::uuid and status = 'queued'`,
    );
    expect(await resign()).toBe(0);
    expect(await jobsOf(id)).toEqual([{ status: "done" }, { status: "cancelled" }]);
    // B's job is signed under the active key and ends done; A stays where it is
    const next = await addKey(doomed);
    await signAll([idB], next);
    expect(await resign()).toBe(0);
    expect(await jobsOf(idB)).toEqual([{ status: "done" }, { status: "done" }]);
  });

  it("a job whose verification holds only revoked signatures is still signable: end refuses it, and done needs a usable signature", async () => {
    const [a, b] = await w.pair();
    const doomed = await addKey();
    const id = await decided(a, doomed);
    const idB = await decided(b, doomed);
    await revoke(doomed);
    expect(await resign()).toBe(2);
    const c = await claimFor(id);
    // signable under the active key, so the job is not ended
    await expectDbError(
      queryRows(
        pgx.worker,
        sql`select end_verification_sign_job(${c.job_id}::uuid, ${c.claim_token}::uuid)`,
      ),
      /still signable/,
    );
    // the guard holds for the owner too: no done without a signature by a key that is not revoked
    await expectDbError(
      pgx.admin.execute(
        sql`update verification_sign_jobs set status = 'done', lease_until = null, claim_token = null
             where id = ${c.job_id}::uuid`,
      ),
      /done only once its verification is signed/,
    );
    const live = await addKey(doomed);
    await signClaim(c, live);
    await signAll([idB], live);
    expect(await jobsOf(id)).toEqual([{ status: "done" }, { status: "done" }]);
  });

  it("batches in id order, a limit from 1 to 10000, READ COMMITTED only", async () => {
    const [a, b] = await w.pair();
    const doomed = await addKey();
    const ids = [await decided(a, doomed), await decided(b, doomed), await decided(a, doomed)];
    await revoke(doomed);
    expect(await resign(2)).toBe(2);
    expect(await resign(2)).toBe(1);
    expect(await resign(2)).toBe(0);
    for (const bad of [0, 10001])
      await expect(resign(bad)).rejects.toThrow(/limit must be 1 to 10000/);
    for (const level of ["repeatable read", "serializable"]) {
      const c = await pgx.adminPool.connect();
      try {
        await c.query(`begin isolation level ${level}`);
        await expect(c.query("select queue_verification_resign()")).rejects.toThrow(
          /read committed/i,
        );
      } finally {
        await c.query("rollback");
        c.release();
      }
    }
    await signAll(ids, await addKey(doomed));
  });

  it("a verification signed with the doomed key while its revocation waited for the key row is queued again (two tenants)", async () => {
    const [a, b] = await w.pair();
    const doomed = await addKey();
    // a signer in flight: it holds the key row FOR SHARE, as the writer reads it (0163)
    const signer = await pgx.adminPool.connect();
    let ids: string[];
    try {
      await signer.query("begin");
      await signer.query("select 1 from receipt_signing_keys where kid = $1 for share", [
        doomed.kid,
      ]);
      // the revocation takes its time (revoked_at) now, then waits for the key row
      const revoking = revoke(doomed);
      let waiting = false;
      for (let i = 0; i < 250 && !waiting; i += 1) {
        const r = await pgx.adminPool.query(
          "select 1 from pg_stat_activity where wait_event_type = 'Lock' and query like '%revoke_receipt_signing_key%'",
        );
        waiting = (r.rowCount ?? 0) > 0;
        if (!waiting) await new Promise((res) => setTimeout(res, 20));
      }
      expect(waiting).toBe(true);
      // meanwhile a verification of each tenant is decided and signed with the doomed key: its
      // first sign job is created after revoked_at and ends done
      ids = [await decided(a, doomed), await decided(b, doomed)];
      await signer.query("commit");
      await revoking;
    } finally {
      signer.release();
    }
    const [k] = await queryRows<{ revoked: boolean }>(
      pgx.admin,
      sql`select revoked_at is not null as revoked from receipt_signing_keys where kid = ${doomed.kid}`,
    );
    expect(k?.revoked).toBe(true);
    for (const id of ids) {
      expect(await kidsOf(id)).toEqual([{ kid: doomed.kid }]);
      expect(await jobsOf(id)).toEqual([{ status: "done" }]);
    }
    expect(await resign()).toBe(2);
    expect(await resign()).toBe(0);
    const live = await addKey(doomed);
    await signAll(ids, live);
    for (const id of ids)
      expect(await kidsOf(id)).toEqual([{ kid: doomed.kid }, { kid: live.kid }]);
    expect(await resign()).toBe(0);
  });

  it("a re-sign under another issuer is refused and stores nothing: the stored bytes stay the only payload (§2.7)", async () => {
    const [a, b] = await w.pair();
    const doomed = await addKey();
    const id = await decided(a, doomed);
    const idB = await decided(b, doomed);
    await revoke(doomed);
    expect(await resign()).toBe(2);
    const stranger = await addKey();
    const c = await claimFor(id);
    await expectDbError(signClaim(c, stranger), /another payload is stored/);
    expect(await kidsOf(id)).toEqual([{ kid: doomed.kid }]);
    expect((await jobsOf(id)).map((j) => j.status)).toEqual(["done", "claimed"]);
    // the same claim signs under a key of the stored payload's issuer
    const live = await addKey(doomed);
    await signClaim(c, live);
    await signAll([idB], live);
    expect(await kidsOf(id)).toEqual([{ kid: doomed.kid }, { kid: live.kid }]);
    expect(await kidsOf(idB)).toEqual([{ kid: doomed.kid }, { kid: live.kid }]);
    // one payload per verification: the re-sign stored the same bytes
    const payloads = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(distinct payload_sha256)::int as n from verification_signatures
           where verification_id in (${id}::uuid, ${idB}::uuid) group by verification_id`,
    );
    expect(payloads).toEqual([{ n: 1 }, { n: 1 }]);
  });

  it("no runtime role may execute it or the helper, and a caller that is not the table owner is refused", async () => {
    const rows = await queryRows<{ f: string; role: string; run: boolean }>(
      pgx.admin,
      sql`select f, r.rolname::text as role, has_function_privilege(r.oid, f, 'EXECUTE') as run
            from unnest(array['queue_verification_resign(integer)', 'verification_signed_usable(uuid)']) f,
                 pg_roles r
           where r.rolname in ('levyrail_app', 'levyrail_auth', 'levyrail_ops', 'levyrail_worker')`,
    );
    expect(rows).toHaveLength(8);
    expect(rows.filter((r) => r.run)).toEqual([]);
    const [a] = await w.pair();
    await expectDbError(
      withOrg(pgx.worker, a.org, (tx) => tx.execute(sql`select queue_verification_resign()`)),
      /permission denied/,
    );
  });
});

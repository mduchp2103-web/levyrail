// REAL POSTGRES, F16-3 (ADR-032 §3.6a): `verification_publishable`, read at every public read, is
// false while the operator's lock stands on the verification's org, so `/rv/<id>` finds nothing; on
// unlock the same public_id answers again and no row is written. Two tenants: B, not locked, is
// served throughout. The twin of receipt-publishable-lock (0192).
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, withOrg } from "../src/index.js";
import { type FreshPostgres, describePg, expectDbError, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

const mint = () => randomBytes(16).toString("base64url");
const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");
const ISS = "https://levyrail.test";

describePg("F16-3: a locked org has no public verification (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let w: ReturnType<typeof verificationWorld>;
  let key: { kid: string; priv: KeyObject };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    w = verificationWorld(pgx, "Vl");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
    await queryRows(pgx.admin, sql`select add_receipt_signing_key(${kid}, ${raw}, ${ISS}, null)`);
    key = { kid, priv: privateKey };
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A VERIFIED verification of `t`, read and signed as the worker does it. */
  const eligible = async (t: Org): Promise<string> => {
    const { id } = await w.create(t, {});
    const job = (await w.claim()).find((r) => r.verification_id === id);
    const reads = JSON.stringify([
      { check: "title", result: "pass", code: null, evidence: { title_sha256: "x" }, checked_at: "2026-12-24T12:00:03.120Z" }, // prettier-ignore
    ]);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
            ${reads}::jsonb, 'VERIFIED', null, null, 'reported', 'page-1')`,
    );
    const [s] = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_verification_sign_job(100, 60) where verification_id = ${id}::uuid`,
    );
    const [p] = await queryRows<{ t: string }>(
      pgx.worker,
      sql`select verification_sign_input(${s?.job_id}::uuid, ${s?.claim_token}::uuid)::text as t`,
    );
    const [b] = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select receipt_jcs(${p?.t ?? ""}::jsonb || jsonb_build_object('iss', ${ISS}::text)) as t`,
    );
    const payload = Buffer.from(b?.t ?? "", "utf8");
    const header = `{"alg":"EdDSA","kid":"${key.kid}","typ":"levyrail-verification+jws"}`;
    const signature = sign(null, Buffer.from(`${b64u(header)}.${b64u(payload)}`), key.priv);
    await queryRows(
      pgx.worker,
      sql`select record_verification_signature(${s?.job_id}::uuid, ${s?.claim_token}::uuid, ${payload},
            sha256(${payload}), ${key.kid}, ${signature})`,
    );
    return id;
  };
  const set = (t: Org, id: string, isPublic: boolean, publicId: string | null) =>
    withOrg(app, t.org, (tx) =>
      queryRows(
        tx,
        sql`select * from set_verification_publication(${id}::uuid, ${t.user}::uuid, ${isPublic}, ${publicId})`,
      ),
    );
  /** The public read, with no org in the session, as levyrail_app (as the public route calls it). */
  const read = (publicId: string) =>
    queryRows<Record<string, unknown>>(app, sql`select * from public_verification(${publicId})`);
  /** The owner's view of the same page (0186): it says what the public read serves. */
  const owned = async (t: Org, id: string) =>
    (
      await withOrg(app, t.org, (tx) =>
        queryRows(tx, sql`select * from verification_publication_of(${id}::uuid)`),
      )
    )[0];
  const rows = (org: string) =>
    queryRows(
      pgx.admin,
      sql`select seq::text, public, public_id from verification_publications where org_id = ${org}::uuid order by seq`,
    );
  const lock = (org: string) =>
    queryRows(pgx.admin, sql`select * from lock_account(${org}::uuid, 'ops', 'audit F16-3')`);
  const unlock = (org: string) =>
    queryRows(pgx.admin, sql`select * from unlock_account(${org}::uuid, 'ops', 'cleared')`);

  it("lock: the page of the locked org is gone, the other org's stays; unlock restores it", async () => {
    const [a, b] = await w.pair();
    const pub = { a: mint(), b: mint() };
    const id = await eligible(a);
    await set(a, id, true, pub.a);
    await set(b, await eligible(b), true, pub.b);
    const own = await owned(a, id);
    expect(own).toMatchObject({ public_id: pub.a });
    const served = { a: await read(pub.a), b: await read(pub.b) };
    expect([served.a.length, served.b.length]).toEqual([1, 1]);
    const before = await rows(a.org);
    for (let round = 0; round < 2; round += 1) {
      await lock(a.org);
      expect(await read(pub.a)).toEqual([]);
      expect(await owned(a, id)).toMatchObject({ public_id: null });
      expect(await read(pub.b)).toEqual(served.b);
      await unlock(a.org);
      expect(await read(pub.a)).toEqual(served.a);
      expect(await owned(a, id)).toEqual(own);
    }
    expect(await rows(a.org)).toEqual(before);
  });

  it("lock: nothing new is published; withdrawing still works, and stays after the unlock", async () => {
    const [a, b] = await w.pair();
    const [one, two, other] = [await eligible(a), await eligible(a), await eligible(b)];
    const pub = mint();
    await set(a, one, true, pub);
    await lock(a.org);
    await expectDbError(set(a, two, true, mint()), /not_publishable/);
    const pubB = mint();
    await set(b, other, true, pubB);
    expect(await read(pubB)).toHaveLength(1);
    await set(a, one, false, null);
    await unlock(a.org);
    expect(await read(pub)).toEqual([]);
    const again = mint();
    await set(a, two, true, again);
    expect(await read(again)).toHaveLength(1);
  });
});

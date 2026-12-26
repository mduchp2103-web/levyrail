// REAL POSTGRES: verification_publication_of (migration 0186; ADR-032 §3.6a, issue #2503), the
// owner's view of a verification's publication, under role levyrail_app. Every case makes its own
// two tenants (A, B), each with its own site, agent, user, keys and connector accounts; each state is
// checked against what the public read (public_verification, 0185) answers for the same id.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, verificationPublicationOf, withOrg } from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";

interface Key {
  kid: string;
  iss: string;
  priv: KeyObject;
}
interface Of {
  is_public: boolean;
  public_id: string | null;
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

describePg("verification_publication_of (0186, real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  let w: ReturnType<typeof verificationWorld>;
  let live: Key;

  /** A real Ed25519 key, active now, of its own issuer (one usable key per issuer, 0114). */
  const addKey = async (iss: string): Promise<Key> => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
    await queryRows(pgx.admin, sql`select add_receipt_signing_key(${kid}, ${raw}, ${iss}, null)`);
    return { kid, iss, priv: privateKey };
  };

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    w = verificationWorld(pgx, "Po");
    live = await addKey("https://levyrail.test");
  });
  afterAll(async () => {
    await pgx.close();
  });

  /** A VERIFIED verification of `t`, decided by the worker's function and signed with `key`. */
  const eligible = async (t: Org, key: Key = live) => {
    const { id } = await w.create(t);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
            ${JSON.stringify([pass("title"), pass("page_found")])}::jsonb, 'VERIFIED', null, null,
            'reported', 'page-1')`,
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
      sql`select receipt_jcs(${p?.t ?? ""}::jsonb || jsonb_build_object('iss', ${key.iss}::text)) as t`,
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
  /** The publication, in the session of `t`'s org, as `t`'s user. */
  const set = (t: Org, id: string, isPublic: boolean, publicId: string | null = mint()) =>
    withOrg(app, t.org, (tx) =>
      queryRows(
        tx,
        sql`select * from set_verification_publication(${id}::uuid, ${t.user}::uuid, ${isPublic}, ${publicId})`,
      ),
    );
  /** The function, in the session of `org` (none: no org in the session). */
  const of = (org: string | null, id: string): Promise<Of[]> => {
    const q = sql`select is_public, public_id from verification_publication_of(${id}::uuid)`;
    return org === null ? queryRows<Of>(app, q) : withOrg(app, org, (tx) => queryRows<Of>(tx, q));
  };
  /** Does the public read answer this id? */
  const served = async (publicId: string) =>
    (await queryRows(app, sql`select 1 from public_verification(${publicId})`)).length === 1;
  const erase = (org: string) =>
    pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into org_content_erasures (org_id, erased_at, erasure_request_id)
            values (${org}::uuid, now(), gen_random_uuid())`,
      );
    });
  const NOT_PUBLIC: Of[] = [{ is_public: false, public_id: null }];

  it("two tenants: the owner sees (true, id), another org and a session with no org see no row, an unknown id no row", async () => {
    const [a, b] = await w.pair();
    const id = await eligible(a);
    const idB = await eligible(b);
    const [pa, pb] = [mint(), mint()];
    await set(a, id, true, pa);
    await set(b, idB, true, pb);
    expect(await served(pa)).toBe(true);
    expect(await of(a.org, id)).toEqual([{ is_public: true, public_id: pa }]);
    expect(await of(b.org, idB)).toEqual([{ is_public: true, public_id: pb }]);
    // another org's verification, a session with no org, an unknown id: the same "no row"
    expect(await of(b.org, id)).toEqual([]);
    expect(await of(a.org, idB)).toEqual([]);
    expect(await of(null, id)).toEqual([]);
    expect(await of(a.org, "00000000-0000-4000-8000-000000000000")).toEqual([]);
  });

  it("never published, withdrawn, published anew: the latest row stands, and (true, id) exactly when the public read answers it", async () => {
    const [a, b] = await w.pair();
    const id = await eligible(a);
    const other = await eligible(b);
    await set(b, other, true);
    expect(await of(a.org, id)).toEqual(NOT_PUBLIC);
    const [p1, p2] = [mint(), mint()];
    await set(a, id, true, p1);
    expect(await of(a.org, id)).toEqual([{ is_public: true, public_id: p1 }]);
    await set(a, id, false);
    expect(await served(p1)).toBe(false);
    expect(await of(a.org, id)).toEqual(NOT_PUBLIC);
    await set(a, id, true, p2);
    expect(await served(p2)).toBe(true);
    expect(await served(p1)).toBe(false);
    expect(await of(a.org, id)).toEqual([{ is_public: true, public_id: p2 }]);
    expect((await of(b.org, other))[0]?.is_public).toBe(true);
  });

  it("a revoked key and an erased org: (false, NULL) while the row still says public, as the public read gives no row; the other org is untouched", async () => {
    const [a, b] = await w.pair();
    const doomed = await addKey("https://doomed-of.test");
    const signedByDoomed = await eligible(a, doomed);
    const kept = await eligible(a);
    const idB = await eligible(b);
    const [pd, pk, pb] = [mint(), mint(), mint()];
    await set(a, signedByDoomed, true, pd);
    await set(a, kept, true, pk);
    await set(b, idB, true, pb);
    await queryRows(
      pgx.admin,
      sql`select revoke_receipt_signing_key(${doomed.kid}, 'compromised')`,
    );
    expect(await served(pd)).toBe(false);
    expect(await of(a.org, signedByDoomed)).toEqual(NOT_PUBLIC);
    expect(await of(a.org, kept)).toEqual([{ is_public: true, public_id: pk }]);
    await erase(a.org);
    expect(await served(pk)).toBe(false);
    expect(await of(a.org, kept)).toEqual(NOT_PUBLIC);
    // the latest rows still say public: the function reads eligibility now, not the row alone
    const [row] = await queryRows<{ public: boolean }>(
      pgx.admin,
      sql`select public from verification_publications where verification_id = ${kept}::uuid order by seq desc limit 1`,
    );
    expect(row?.public).toBe(true);
    expect(await served(pb)).toBe(true);
    expect(await of(b.org, idB)).toEqual([{ is_public: true, public_id: pb }]);
  });

  it("an agency gets no row for its client's verification, though RLS shows it, and the client none for the agency's: only the session's own org", async () => {
    const [client, agency] = await w.pair();
    await pgx.admin.execute(
      sql`update organizations set parent_org_id = ${agency.org}::uuid where id = ${client.org}::uuid`,
    );
    const id = await eligible(client);
    const own = await eligible(agency);
    const pid = mint();
    await set(client, id, true, pid);
    await set(agency, own, true);
    const visible = await withOrg(app, agency.org, (tx) =>
      queryRows<{ n: number }>(
        tx,
        sql`select count(*)::int as n from verifications where id = ${id}::uuid`,
      ),
    );
    expect(visible[0]?.n).toBe(1);
    expect(await of(agency.org, id)).toEqual([]);
    expect(await of(client.org, own)).toEqual([]);
    expect(await of(client.org, id)).toEqual([{ is_public: true, public_id: pid }]);
  });

  it("signed again under a current key after a revocation: the same public id reads true again, as the public read answers it (§3.6a)", async () => {
    const [a, b] = await w.pair();
    const old = await addKey("https://old-of.test");
    const id = await eligible(a, old);
    const idB = await eligible(b);
    const pid = mint();
    await set(a, id, true, pid);
    await set(b, idB, true);
    await queryRows(pgx.admin, sql`select revoke_receipt_signing_key(${old.kid}, 'compromised')`);
    expect(await of(a.org, id)).toEqual(NOT_PUBLIC);
    // a later signature under the current key, as a re-sign stores it (ADR-018a §2.5, §2.7); put in as
    // the owner, as 0185's test does
    await pgx.admin.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await tx.execute(
        sql`insert into verification_signatures (id, org_id, verification_id, kid, payload, payload_sha256, signature, signed_at)
            select gen_random_uuid(), org_id, verification_id, ${live.kid}, payload, payload_sha256, signature,
                   signed_at + interval '1 second'
              from verification_signatures where verification_id = ${id}::uuid and kid = ${old.kid}`,
      );
    });
    expect(await served(pid)).toBe(true);
    expect(await of(a.org, id)).toEqual([{ is_public: true, public_id: pid }]);
    expect((await of(b.org, idB))[0]?.is_public).toBe(true);
  });

  it("granted to levyrail_app only; levyrail_auth, levyrail_ops and public may not call it", async () => {
    const rows = await queryRows<{ r: string; ok: boolean }>(
      pgx.admin,
      sql`select r, has_function_privilege(r, 'verification_publication_of(uuid)', 'execute') as ok
            from unnest(array['levyrail_app', 'levyrail_worker', 'levyrail_auth', 'levyrail_ops', 'public']) r`,
    );
    expect(rows).toEqual([
      { r: "levyrail_app", ok: true },
      // by its membership in levyrail_app (0107), as for public_verification; with no org in the
      // session the function answers no row
      { r: "levyrail_worker", ok: true },
      { r: "levyrail_auth", ok: false },
      { r: "levyrail_ops", ok: false },
      { r: "public", ok: false },
    ]);
    const [a] = await w.pair();
    const id = await eligible(a);
    await set(a, id, true);
    expect(
      await queryRows(pgx.worker, sql`select * from verification_publication_of(${id}::uuid)`),
    ).toEqual([]);
  });

  it("the TypeScript wrapper: verificationPublicationOf", async () => {
    const [a, b] = await w.pair();
    const id = await eligible(a);
    const never = await eligible(a);
    const pid = mint();
    await set(a, id, true, pid);
    await withOrg(app, a.org, async (tx) => {
      expect(await verificationPublicationOf(tx, id)).toEqual({ public: true, publicId: pid });
      expect(await verificationPublicationOf(tx, never)).toEqual({ public: false, publicId: null });
    });
    await withOrg(app, b.org, async (tx) => {
      expect(await verificationPublicationOf(tx, id)).toBeNull();
    });
  });
});

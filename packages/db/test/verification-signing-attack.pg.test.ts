// REAL POSTGRES, independent tester (C10): the builder and the signature store of the verify-only
// receipt (ADR-032 §3.6, migrations 0162 and 0163) against the offline verifier of C3
// (`verifyVerificationReceipt`, #2157). C1's tests pin the builder's content row by row; here the
// only judge is the verifier: whatever the database builds, signs with a real Ed25519 key, stores
// and serves is read back as a compact JWS and must verify for the caller's verification id.
// Two tenants (A, B); each case makes its own.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { verificationSignature, withOrg } from "../src/index.js";
import { type FreshPostgres, describePg, freshPostgres, queryRows } from "./pg.js";
import { type Org, verificationWorld } from "./verification-fixtures.js";
import { verifyVerificationReceipt } from "../../sdk-ts/src/receipt/verification.js";

const ISS = "https://levyrail.test";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawPublic = Buffer.from(
  (publicKey.export({ format: "jwk" }) as { x: string }).x,
  "base64url",
);
const KID = `lr-202612-${createHash("sha256").update(rawPublic).digest("hex").slice(0, 8)}`;
const b64u = (b: Uint8Array | string) => Buffer.from(b).toString("base64url");
const jwks = {
  issuer: ISS,
  keys: [
    {
      kty: "OKP",
      crv: "Ed25519",
      alg: "EdDSA",
      use: "sig",
      kid: KID,
      x: rawPublic.toString("base64url"),
      status: "active",
      created_at: "2026-12-01T00:00:00.000Z",
      activated_at: "2026-12-02T00:00:00.000Z",
      retired_at: null,
      revoked_at: null,
      untrusted_from: null,
    },
  ],
};

interface Read {
  check: string;
  result: string;
  code: string | null;
  evidence: Record<string, string>;
  checked_at: string;
}
const read = (check: string, result: string, at: string, code?: string | null): Read => ({
  check,
  result,
  code: code === undefined ? (result === "pass" ? null : check) : code,
  evidence: { title_sha256: "x" },
  checked_at: at,
});
const AT = "2026-12-24T12:00:03.120Z";

describePg("verification signing: builder and store against the offline verifier", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;

  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "Vs");
    await queryRows(
      pgx.admin,
      sql`select (add_receipt_signing_key(${KID}, ${rawPublic}, ${ISS})).kid`,
    );
  });
  afterAll(async () => {
    await pgx.close();
  });

  /**
   * A verification of `t` decided as given, signed as the signer job does with the test's key,
   * stored, and read back as GET does. `org` is the reader's org (default the owner's).
   */
  const decided = async (
    t: Org,
    o: {
      verdict: string;
      code?: string | null;
      reads?: Read[];
      failed?: string | null;
      matchedBy?: string | null;
      objectKey?: string | null;
      idem?: string;
    },
  ) => {
    const { id } = await w.create(t, o.idem === undefined ? {} : { idem: o.idem });
    const job = (await w.claim()).find((r) => r.verification_id === id);
    await queryRows(
      pgx.worker,
      sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
            ${JSON.stringify(o.reads ?? [read("title", "pass", AT)])}::jsonb, ${o.verdict},
            ${o.code ?? null}, ${o.failed ?? null}, ${o.matchedBy === undefined ? null : o.matchedBy},
            ${o.objectKey === undefined ? "obj-1" : o.objectKey})`,
    );
    const [s] = await queryRows<{ job_id: string; claim_token: string }>(
      pgx.worker,
      sql`select job_id, claim_token from claim_verification_sign_job(100, 60) where verification_id = ${id}::uuid`,
    );
    const [b] = await queryRows<{ p: Record<string, unknown> }>(
      pgx.worker,
      sql`select verification_sign_input(${s?.job_id}::uuid, ${s?.claim_token}::uuid) as p`,
    );
    const [t2] = await queryRows<{ t: string }>(
      pgx.admin,
      sql`select receipt_jcs(${JSON.stringify(b?.p)}::jsonb || jsonb_build_object('iss', ${ISS}::text)) as t`,
    );
    const payload = t2?.t ?? "";
    const header = `{"alg":"EdDSA","kid":"${KID}","typ":"levyrail-verification+jws"}`;
    const sig = sign(null, Buffer.from(`${b64u(header)}.${b64u(payload)}`, "ascii"), privateKey);
    await queryRows(
      pgx.worker,
      sql`select record_verification_signature(${s?.job_id}::uuid, ${s?.claim_token}::uuid,
            convert_to(${payload}, 'UTF8'), sha256(convert_to(${payload}, 'UTF8')), ${KID}, ${sig})`,
    );
    const got = await withOrg(pgx.app, t.org, (tx) => verificationSignature(tx, id));
    return { id, payload, jws: got?.jws ?? "", core: b?.p ?? {} };
  };
  const verify = (jws: string, id: string) =>
    verifyVerificationReceipt(jws, jwks, { expectedIssuer: ISS, expectedVerificationId: id });

  it("every verdict and code of the §3.3 table is a receipt the verifier accepts", async () => {
    const [a] = await w.pair();
    const table: Array<Parameters<typeof decided>[1]> = [
      { verdict: "VERIFIED", matchedBy: "reported" },
      { verdict: "VERIFIED", matchedBy: "search" },
      ...[
        "title",
        "status",
        "text",
        "properties",
        "wrong_parent",
        "author",
        "amount",
        "currency",
      ].map((c) => ({
        verdict: "MISMATCH",
        code: c,
        failed: c,
        matchedBy: "reported",
        reads: [read(c, "fail", AT)],
      })),
      ...[
        "item_not_found",
        "page_not_found",
        "reported_not_in_channel",
        "reported_not_in_payment",
      ].map((c) => ({ verdict: "NOT_FOUND", code: c, reads: [read("page_found", "fail", AT, c)] })),
      ...["pending", "not_published", "provider_unavailable"].map((c) => ({
        verdict: "PENDING",
        code: c,
        reads: [read("page_found", "fail", AT, c)],
      })),
      { verdict: "UNVERIFIABLE", code: "read_failed", reads: [] },
    ];
    const seen: string[] = [];
    for (const o of table) {
      const d = await decided(a, o);
      const v = await verify(d.jws, d.id);
      expect(v.result, `${o.verdict}/${o.code ?? "-"}`).toBe("valid");
      const p = v.payload as unknown as Record<string, unknown> | undefined;
      expect(p?.["verdict"]).toBe(o.verdict);
      expect(p?.["code"]).toBe(o.code ?? null); // null exactly for VERIFIED
      expect(p?.["verification_id"]).toBe(d.id);
      expect(p?.["matched_by"]).toBe(o.matchedBy ?? null);
      expect(p?.["failed"]).toBe(o.failed ?? null);
      expect(p?.["tier"]).toBe("lite");
      // the object is bound to its provider and key, as ADR-032 §3.2 says
      expect(p?.["object_sha256"]).toBe(
        createHash("sha256")
          .update(`${String(p?.["provider"])}:obj-1`)
          .digest("hex"),
      );
      expect(p?.["iss"]).toBe(ISS);
      seen.push(`${o.verdict}/${o.code ?? "-"}`);
    }
    expect(seen).toHaveLength(table.length);
    // the stored bytes are the signed bytes: the middle segment is exactly the builder's payload
    const d = await decided(a, { verdict: "VERIFIED", matchedBy: "reported" });
    expect(Buffer.from(d.jws.split(".")[1] ?? "", "base64url").toString("ascii")).toBe(d.payload);
    // and a receipt does not stand for another verification, another tenant's included
    const [, b] = await w.pair();
    const other = await decided(b, { verdict: "VERIFIED", matchedBy: "reported" });
    expect((await verify(d.jws, other.id)).result).toBe("malformed");
    expect((await verify(other.jws, d.id)).result).toBe("malformed");
  });

  it("the order of checks survives collation, ties, precision and case: the verifier is the judge", async () => {
    const [a] = await w.pair();
    // names that a locale-aware collation orders differently from code points, equal instants,
    // and instants that differ only below the millisecond
    const names = ["b", "q", "a", "a_b", "ab", "a0", "a9z", "a_", "z", "a__"];
    const reads = [
      ...names.map((n) => read(n, "pass", AT)),
      read("sub_a", "pass", "2026-12-24T12:00:03.1204Z"),
      read("sub_b", "pass", "2026-12-24T12:00:03.1206Z"),
      read("zz_first", "pass", "2026-12-24T12:00:04.100Z"),
      read("aa_second", "pass", "2026-12-24T12:00:04.900Z"),
      read("early", "pass", "2026-12-24T12:00:01.000Z"),
      read("zone", "pass", "2026-12-24T14:00:02.500+02:00"),
    ].reverse();
    const d = await decided(a, { verdict: "VERIFIED", matchedBy: "reported", reads });
    const v = await verify(d.jws, d.id);
    expect(v.result).toBe("valid");
    const checks = [...(v.payload?.checks ?? [])];
    expect(checks).toHaveLength(reads.length);
    // an oracle of §3.6's order: (checked_at, check, result) by code point
    const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
    const want = [...checks].sort(
      (p, q) => cmp(p.checked_at, q.checked_at) || cmp(p.check, q.check) || cmp(p.result, q.result),
    );
    expect(checks).toEqual(want);
    // every instant is the millisecond form, in Z
    for (const c of checks)
      expect(c.checked_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    // the +02:00 read is 12:00:02.500Z and sorts between the 12:00:01 and the 12:00:03 reads
    expect(checks.findIndex((c) => c.check === "zone")).toBe(
      checks.findIndex((c) => c.check === "early") + 1,
    );
  });

  it("no tenant, agent, key, account, user or caller text is in the receipt; two orgs, one object, two receipts", async () => {
    const [a, b] = await w.pair();
    const da = await decided(a, { verdict: "VERIFIED", matchedBy: "reported" });
    const db = await decided(b, { verdict: "VERIFIED", matchedBy: "reported" });
    expect(da.id).not.toBe(db.id);
    expect(da.jws).not.toBe(db.jws);
    for (const [d, t] of [
      [da, a],
      [db, b],
    ] as const) {
      expect((await verify(d.jws, d.id)).result).toBe("valid");
      const text = Buffer.from(d.jws.split(".")[1] ?? "", "base64url").toString("ascii");
      for (const secret of [
        t.org,
        t.agent,
        t.keys[0],
        t.notion,
        t.slack,
        t.user,
        "obj-1",
        "Launch notes",
        "n8n",
        "idempotency",
        "k-",
      ]) {
        if (typeof secret === "string" && secret !== "") expect(text, secret).not.toContain(secret);
      }
      // the other org's ids are not in it either
      const o = t === a ? b : a;
      for (const secret of [o.org, o.agent, o.keys[0], o.notion]) {
        if (typeof secret === "string") expect(text, secret).not.toContain(secret);
      }
      expect(Object.keys(JSON.parse(text) as object)).toHaveLength(18);
    }
    // each org reads only its own signature; the other's id answers null, not an error or a row
    expect(await withOrg(pgx.app, b.org, (tx) => verificationSignature(tx, da.id))).toBeNull();
    expect(await withOrg(pgx.app, a.org, (tx) => verificationSignature(tx, db.id))).toBeNull();
    // one signature row per verification, and the stored bytes did not change by being read twice
    const rows = await queryRows<{ n: number }>(
      pgx.admin,
      sql`select count(*)::int as n from verification_signatures where verification_id = ${da.id}::uuid`,
    );
    expect(rows[0]?.n).toBe(1);
    const again = await withOrg(pgx.app, a.org, (tx) => verificationSignature(tx, da.id));
    expect(again?.jws).toBe(da.jws);
  });

  it("a repeat of a verified object names the first in its own org only, never another org's", async () => {
    const [a, b] = await w.pair();
    const first = await decided(a, { verdict: "VERIFIED", matchedBy: "reported" });
    const again = await decided(a, { verdict: "VERIFIED", matchedBy: "reported" });
    const other = await decided(b, { verdict: "VERIFIED", matchedBy: "reported" });
    const p = (d: typeof first) =>
      JSON.parse(Buffer.from(d.jws.split(".")[1] ?? "", "base64url").toString("ascii")) as Record<
        string,
        unknown
      >;
    for (const d of [first, again, other]) expect((await verify(d.jws, d.id)).result).toBe("valid");
    expect(p(first)["duplicate_of"]).toBeNull();
    expect(p(again)["duplicate_of"]).toBe(first.id);
    // the same object in the other org is its own first decision: no id of A's reaches B's receipt
    expect(p(other)["duplicate_of"]).toBeNull();
    expect(JSON.stringify(p(other))).not.toContain(first.id);
    expect(JSON.stringify(p(other))).not.toContain(again.id);
  });

  it("a stored receipt that is changed afterwards is refused by the verifier, whichever part", async () => {
    const [a] = await w.pair();
    const d = await decided(a, { verdict: "VERIFIED", matchedBy: "reported" });
    const [h, p, s] = d.jws.split(".") as [string, string, string];
    const flip = (seg: string) => `${seg.slice(0, 5)}${seg[5] === "A" ? "B" : "A"}${seg.slice(6)}`;
    for (const bad of [`${flip(h)}.${p}.${s}`, `${h}.${flip(p)}.${s}`, `${h}.${p}.${flip(s)}`]) {
      const v = await verify(bad, d.id);
      expect(v.result).not.toBe("valid");
      expect(v.result).not.toBe("valid_key_retired");
    }
    // a verdict rewritten and the payload re-encoded under the same signature
    const fake = Buffer.from(d.payload.replace('"verdict":"VERIFIED"', '"verdict":"MISMATCH"'));
    expect((await verify(`${h}.${b64u(fake)}.${s}`, d.id)).result).not.toBe("valid");
  });

  it("the ceiling of the table, 32 reads with 64-character names, is a receipt the verifier accepts", async () => {
    const [a] = await w.pair();
    // names are lowercase, at most 64 characters, and at most 32 reads (0152, 0154)
    const reads = Array.from({ length: 32 }, (_, i) =>
      read(`c${String(i).padStart(2, "0")}${"x".repeat(61)}`, "pass", AT),
    );
    expect(reads[0]?.check).toHaveLength(64);
    const d = await decided(a, { verdict: "VERIFIED", matchedBy: "reported", reads });
    const v = await verify(d.jws, d.id);
    expect(v.result).toBe("valid");
    expect(d.payload.length).toBeLessThanOrEqual(16_384);
    expect(v.payload?.checks).toHaveLength(32);
    // a 33rd read is refused by the writer of the reads, so no larger receipt exists
    const { id } = await w.create(a);
    const job = (await w.claim()).find((r) => r.verification_id === id);
    await expect(
      queryRows(
        pgx.worker,
        sql`select * from record_verification_read(${job?.job_id}::uuid, ${job?.claim_token}::uuid,
              ${JSON.stringify([...reads, read("extra", "pass", AT)])}::jsonb, 'VERIFIED', null, null,
              'reported', 'obj-1')`,
      ),
    ).rejects.toThrow();
  });
});

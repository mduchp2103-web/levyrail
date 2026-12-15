// REAL POSTGRES: listReceiptSigningKeys, the reader of the JWKS route (ADR-018 §5, ADR-018a §2.3).
// The keys are a global table (no tenant): the reader runs as levyrail_app with no org in the
// session, and returns the same rows inside the session of either of two orgs.
import { createHash, generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Db, listReceiptSigningKeys, withOrg } from "../src/index.js";
import { createOrg } from "./fixtures.js";
import { type FreshPostgres, describePg, freshPostgres } from "./pg.js";

const HOUR = 3_600_000;
const ISS = "https://api.reader.example";
const OTHER = "https://api.other.example";

/** A fresh Ed25519 key: its raw 32-byte public key and its kid (ADR-018a §2.1). */
const newKey = () => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const h = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return { raw, kid: `lr-202612-${h}` };
};

describePg("listReceiptSigningKeys (real Postgres)", () => {
  let pgx: FreshPostgres;
  let app: Db;
  const orgs: string[] = [];
  const k = { first: newKey(), revoked: newKey(), next: newKey(), other: newKey() };
  let later = new Date();

  const add = (key: { kid: string; raw: Buffer }, issuer: string, at: Date | null = null) =>
    pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3, $4)", [
      key.kid,
      key.raw,
      issuer,
      at,
    ]);

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const name of ["A", "B"]) orgs.push(await createOrg(pgx.admin, name));
    later = new Date(Date.now() + 48 * HOUR);
    // One statement each, so created_at is strictly increasing in this order.
    await add(k.first, ISS);
    await add(k.other, OTHER);
    await add(k.revoked, ISS, new Date(Date.now() + 25 * HOUR));
    await add(k.next, ISS, later);
    await pgx.adminPool.query("select retire_receipt_signing_key($1)", [k.first.kid]);
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'compromised')", [
      k.revoked.kid,
    ]);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("lists every key of the issuer oldest first, with its status and public bytes", async () => {
    const rows = await listReceiptSigningKeys(app, ISS);
    expect(rows.map((r) => r.kid)).toEqual([k.first.kid, k.revoked.kid, k.next.kid]);
    expect(rows.map((r) => r.status)).toEqual(["retired", "revoked", "active"]);
    const [first, revoked, next] = rows;
    expect(Buffer.from(first?.publicKey ?? [])).toEqual(k.first.raw);
    expect(Buffer.from(next?.publicKey ?? [])).toEqual(k.next.raw);
    expect(first).toMatchObject({ alg: "EdDSA", crv: "Ed25519", revokedAt: null });
    expect(first?.retiredAt).toBeInstanceOf(Date);
    expect(revoked).toMatchObject({ revokeReason: "compromised", retiredAt: null });
    expect(revoked?.revokedAt).toBeInstanceOf(Date);
    // A key is listed from created_at even while its activation is in the future (ADR-018 §5).
    expect(next?.activatedAt.getTime()).toBe(later.getTime());
    expect(next?.createdAt.getTime()).toBeLessThan(later.getTime());
    expect(Object.keys(next ?? {})).not.toContain("issuer");
  });

  it("never returns another issuer's keys; an unknown issuer has none", async () => {
    expect((await listReceiptSigningKeys(app, OTHER)).map((r) => r.kid)).toEqual([k.other.kid]);
    expect(await listReceiptSigningKeys(app, "https://api.unknown.example")).toEqual([]);
    expect(await listReceiptSigningKeys(app, `${ISS}/`)).toEqual([]);
  });

  it("is the same global list inside the session of either org", async () => {
    const plain = await listReceiptSigningKeys(app, ISS);
    for (const org of orgs) {
      expect(await withOrg(app, org, (tx) => listReceiptSigningKeys(tx, ISS))).toEqual(plain);
    }
  });
});

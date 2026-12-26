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

type Key = { kid: string; raw: Buffer };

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
  // Four keys of ISS, added in this order. Their kids are in the reverse order and their
  // activation times in yet another order, so only `created_at` gives the order the reader
  // promises (a sort by kid or by activated_at fails the first case).
  const [first, revoked, next, both] = Array.from({ length: 4 }, newKey).sort((a, b) =>
    b.kid.localeCompare(a.kid),
  ) as [Key, Key, Key, Key];
  const other = newKey();
  const at = { first: 72, revoked: 25, next: 48, both: 30 };
  const when = (h: number) => new Date(start + h * HOUR);
  let start = 0;

  const add = (key: Key, issuer: string, activatedAt: Date) =>
    pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3, $4)", [
      key.kid,
      key.raw,
      issuer,
      activatedAt,
    ]);
  const retire = (key: Key) =>
    pgx.adminPool.query("select retire_receipt_signing_key($1)", [key.kid]);
  const revoke = (key: Key) =>
    pgx.adminPool.query("select revoke_receipt_signing_key($1, 'compromised')", [key.kid]);

  beforeAll(async () => {
    pgx = await freshPostgres();
    app = pgx.app;
    for (const name of ["A", "B"]) orgs.push(await createOrg(pgx.admin, name));
    start = Date.now();
    // One statement each, so created_at is strictly increasing in this order.
    await add(first, ISS, when(at.first));
    await add(other, OTHER, when(1));
    await add(revoked, ISS, when(at.revoked));
    await add(next, ISS, when(at.next));
    await add(both, ISS, when(at.both));
    await retire(first);
    await revoke(revoked);
    // A retired key found compromised later: both times are set, and revoked wins (ADR-018 §5).
    await retire(both);
    await revoke(both);
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("lists every key of the issuer by created_at, with its status and public bytes", async () => {
    const rows = await listReceiptSigningKeys(app, ISS);
    expect(rows.map((r) => r.kid)).toEqual([first.kid, revoked.kid, next.kid, both.kid]);
    expect(rows.map((r) => r.status)).toEqual(["retired", "revoked", "active", "revoked"]);
    const [r1, r2, r3, r4] = rows;
    expect(Buffer.from(r1?.publicKey ?? [])).toEqual(first.raw);
    expect(Buffer.from(r3?.publicKey ?? [])).toEqual(next.raw);
    expect(r1).toMatchObject({ alg: "EdDSA", crv: "Ed25519", revokedAt: null });
    expect(r1?.retiredAt).toBeInstanceOf(Date);
    expect(r2?.retiredAt).toBeNull();
    expect(r2?.revokedAt).toBeInstanceOf(Date);
    expect(r4?.retiredAt).toBeInstanceOf(Date);
    expect(r4?.revokedAt?.getTime()).toBeGreaterThanOrEqual(r4?.retiredAt?.getTime() ?? Infinity);
    // A key is listed whatever its activation time, a future one included (ADR-018 §5).
    expect(r3?.activatedAt.getTime()).toBe(when(at.next).getTime());
    expect(r3?.createdAt.getTime()).toBeLessThan(when(at.next).getTime());
    // Exactly these members: no issuer, no revoke reason, nothing a later `select()` would add.
    expect(Object.keys(r4 ?? {}).sort()).toEqual([
      "activatedAt",
      "alg",
      "createdAt",
      "crv",
      "kid",
      "publicKey",
      "retiredAt",
      "revokedAt",
      "status",
      "untrustedFrom",
    ]);
  });

  it("never returns another issuer's keys; an unknown issuer has none", async () => {
    expect((await listReceiptSigningKeys(app, OTHER)).map((r) => r.kid)).toEqual([other.kid]);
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

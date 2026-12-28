// ADR-038 §2.5 on a real PostgreSQL, with nothing of the signer replaced: a check asked for by the app
// is read by its lane, signed by the same pass that signs every verification, shown on its page, and
// its signature stands in the offline verifier of the SDK. A customer's verification is signed in the
// same pass. Only the answer of the site is made up.
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  createPublicCheck,
  newPublicVerificationId,
  publicVerification,
  publicVerificationHost,
  withdrawPublicCheck,
} from "@levyrail/db";
import { verifyVerificationReceipt } from "@levyrail/sdk";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type FreshPostgres,
  describePg,
  freshPostgres,
  queryRows,
} from "../../../packages/db/test/pg.js";
import { H, type Org, verificationWorld } from "../../../packages/db/test/verification-fixtures.js";
import { SigningGate, readSigningConfig } from "../src/receipt-signing.js";
import { runVerificationSignPass } from "../src/verification-sign-job.js";
import { publicCheckPass } from "../src/verify/public-check-pass.js";

const ISS = "https://api.public-check.example";
const TEXT = "The library is open today";
const FILLER = "Opening hours and news of the town library. ".repeat(8);

describePg("a check of a public page, from the request to the page (real Postgres)", () => {
  let pgx: FreshPostgres;
  let w: ReturnType<typeof verificationWorld>;
  let a: Org;
  let b: Org;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
  // As the API publishes it: every member is there, null when it does not apply.
  const keySet = {
    issuer: ISS,
    keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid, x: raw.toString("base64url"), status: "active", created_at: "2026-12-01T00:00:00.000Z", activated_at: "2026-12-01T00:00:00.000Z", retired_at: null, revoked_at: null, untrusted_from: null }], // prettier-ignore
  };
  let gate: SigningGate;
  const lines: string[] = [];
  beforeAll(async () => {
    pgx = await freshPostgres();
    w = verificationWorld(pgx, "public-chain");
    [a, b] = await w.pair();
    await pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3)", [kid, raw, ISS]);
    gate = new SigningGate(
      readSigningConfig(
        {
          LEVYRAIL_RECEIPT_SIGNING_KEY: privateKey
            .export({ format: "der", type: "pkcs8" })
            .toString("base64"),
          LEVYRAIL_RECEIPT_SIGNING_KID: kid,
          LEVYRAIL_RECEIPT_ISSUER: ISS,
        },
        "production",
      ),
      (l) => lines.push(l),
    );
    await gate.refresh(pgx.worker, new Date());
    expect(gate.on).toBe(true);
  }, 60_000);
  afterAll(async () => {
    await pgx.close();
  });

  const ask = async (name: string) => {
    const c = { id: randomUUID(), publicId: newPublicVerificationId(), url: `https://${name}.example.org/news` }; // prettier-ignore
    await createPublicCheck(pgx.app, { verificationId: c.id, publicId: c.publicId, url: c.url, site: new URL(c.url).hostname, contains: TEXT, expectedSha256: H, secretSha256: H }); // prettier-ignore
    return c;
  };
  const read = publicCheckPass({
    on: true,
    read: (url) =>
      Promise.resolve({
        kind: "page", host: new URL(url).hostname, status: 200, finalUrl: url, type: "text/html",
        text: `<p>${url.includes("other") ? "" : TEXT}. ${FILLER}</p>`, characterSet: "utf-8", bytes: 500, sha256: H,
        wholeBody: true, redirects: 0, addressClass: "public",
      }), // prettier-ignore
  });
  const signAll = async () => {
    const errors: unknown[] = [];
    const deps = { db: pgx.worker, now: () => new Date(), signing: { gate, log: (l: string) => lines.push(l) } }; // prettier-ignore
    const n = await runVerificationSignPass(deps, 60, 50, (e) => errors.push(e));
    expect(errors).toEqual([]);
    return n;
  };
  const open = (id: string) =>
    queryRows<{ status: string }>(pgx.admin, sql`select status from verification_sign_jobs where verification_id = ${id}::uuid`).then((r) => r.map((x) => x.status)); // prettier-ignore

  it("ends in a page whose signature stands offline and binds the address and the text's hash", async () => {
    const c = await ask("town");
    const other = await ask("other");
    const own = [await w.create(a), await w.create(b)];
    for (const j of await w.claim())
      await queryRows(pgx.worker, sql`select * from record_verification_read(${j.job_id}::uuid, ${j.claim_token}::uuid, '[{"check":"page_found","result":"pass","code":null,"evidence":{"title_sha256":"x"},"checked_at":"2026-12-24T12:00:03.120Z"}]'::jsonb, 'VERIFIED', null, null, 'reported', 'obj-1')`); // prettier-ignore
    expect(await read(pgx.worker, () => false)).toBe(2);
    expect(await publicVerification(pgx.app, c.publicId), "before the signature").toBeNull();
    expect(await signAll(), "the checks and the two customers' in one pass").toBe(4);
    for (const v of own) expect(await open(v.id)).toEqual(["done"]);

    const page = await publicVerification(pgx.app, c.publicId);
    expect(await publicVerificationHost(pgx.app, c.publicId)).toBe("town.example.org");
    const checked = await verifyVerificationReceipt(page?.signature.jws ?? "", keySet, { expectedIssuer: ISS, expectedVerificationId: c.id }); // prettier-ignore
    expect(checked).toMatchObject({ result: "valid", kid });
    const payload = JSON.parse(Buffer.from((page?.signature.jws ?? "").split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>; // prettier-ignore
    expect(payload).toMatchObject({
      iss: ISS,
      verification_id: c.id,
      type: "web.page_contains",
      provider: "web",
      object_sha256: createHash("sha256").update(`web:${c.url}`).digest("hex"),
      expected_sha256: H,
      since_by: "caller",
      verdict: "VERIFIED",
      code: null,
      matched_by: "reported",
      external_sha256: null,
      duplicate_of: null,
      rechecks_of: null,
      tier: "lite",
    });
    expect(payload["checks"]).toEqual([{ check: "page_text", result: "pass", checked_at: page?.checks[0]?.checkedAt }]); // prettier-ignore
    expect(JSON.stringify(payload)).not.toMatch(/town|library|news/);
    // A MISMATCH is signed for its asker and has no page.
    expect(await open(other.id)).toEqual(["done"]);
    expect(await publicVerification(pgx.app, other.publicId)).toBeNull();
  });

  it("withdrawn before the signature: nothing is signed, and its job ends", async () => {
    const c = await ask("gone");
    await read(pgx.worker, () => false);
    expect(await withdrawPublicCheck(pgx.app, c.publicId, H)).toBe(true);
    expect(await signAll()).toBe(1);
    expect(await queryRows(pgx.admin, sql`select 1 from verification_signatures where verification_id = ${c.id}::uuid`)).toEqual([]); // prettier-ignore
    expect(await open(c.id)).toEqual(["cancelled"]); // once, and never tried again
    expect(await publicVerification(pgx.app, c.publicId)).toBeNull();
  });
});

// REAL POSTGRES, ADR-018 §5 and ADR-023 §4.3, #1401: after a revocation the public key list still answers.
// It shows the revoked key with `revoked_at` and `untrusted_from`, and the SDK's offline verifier, given that
// very list, refuses what the key signed, while the issuer's other keys go on verifying. The table is
// global (no tenant): the two issuers here are two deployments, and one's revocation changes nothing of the other's.
import { type KeyObject, createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { ReceiptKeysResponse } from "@levyrail/contracts/api";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type FreshPostgres, describePg, freshPostgres } from "../../../packages/db/test/pg.js";
import { canonicalBytes, verifyReceipt } from "../../../packages/sdk-ts/src/index.js";
import { createApp } from "../src/index.js";
import { PEPPER } from "./actions-harness.js";

const [ISS_A, ISS_B] = ["https://api.rev-a.example", "https://api.rev-b.example"] as [
  string,
  string,
];
const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url");
  const kid = `lr-202612-${createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
  return { raw, kid, privateKey };
};
/** The payload of the contract's first signed receipt, for another issuer. */
const vectors = JSON.parse(
  readFileSync(new URL("../../../tests/contract/fixtures/signed-receipts/jws.json", import.meta.url), "utf8"), // prettier-ignore
) as { cases: { jws: string }[] };
const payload = JSON.parse(Buffer.from(vectors.cases[0]?.jws.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, string>; // prettier-ignore
const jwsOf = (k: { kid: string; privateKey: KeyObject }, iss: string) => {
  const b64 = (v: object) => Buffer.from(canonicalBytes(v as never)).toString("base64url");
  const input = `${b64({ alg: "EdDSA", kid: k.kid, typ: "levyrail-receipt+jws" })}.${b64({ ...payload, iss })}`; // prettier-ignore
  return `${input}.${sign(null, Buffer.from(input), k.privateKey).toString("base64url")}`;
};

describePg("the public key list after a revocation (real Postgres)", () => {
  let pgx: FreshPostgres;
  const [leaked, next, lost, other] = [newKey(), newKey(), newKey(), newKey()];
  const list = async (issuer: string) => {
    const app = createApp({ db: pgx.app, apiKey: { pepper: PEPPER }, receiptIssuer: issuer });
    const r = await app.request("/.well-known/levyrail-receipt-keys.json");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("public, max-age=300");
    return ReceiptKeysResponse.parse(await r.json());
  };
  const verdict = async (k: typeof leaked, jwks: object, iss = ISS_A) =>
    (await verifyReceipt(jwsOf(k, iss), jwks, { expectedIssuer: iss })).result;

  beforeAll(async () => {
    pgx = await freshPostgres();
    const add = (k: typeof leaked, iss: string, wait = "0") =>
      pgx.adminPool.query("select add_receipt_signing_key($1, $2, $3, now() + $4::interval)", [k.kid, k.raw, iss, wait]); // prettier-ignore
    await add(leaked, ISS_A, "1 second");
    await add(lost, ISS_A, "25 hours");
    await add(next, ISS_A, "25 hours");
    await add(other, ISS_B, "1 second");
  });
  afterAll(async () => {
    await pgx.close();
  });

  it("answers with the revoked key and its times; the verifier refuses that key and no other", async () => {
    const before = await list(ISS_A);
    expect(await verdict(leaked, before)).toBe("valid");
    const at = (await pgx.adminPool.query<{ t: Date }>("select date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond' t")).rows[0]?.t; // prettier-ignore
    await new Promise((r) => setTimeout(r, 20));
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'compromised', $2)", [leaked.kid, at]); // prettier-ignore
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'lost')", [lost.kid]);

    const after = await list(ISS_A);
    expect(after.keys.map((k) => [k.kid, k.status])).toEqual(
      before.keys.map((k) => [k.kid, k.kid === next.kid ? "active" : "revoked"]),
    );
    const of = (kid: string) => after.keys.find((k) => k.kid === kid);
    expect(of(leaked.kid)?.untrusted_from).toBe(at?.toISOString());
    expect(Date.parse(of(leaked.kid)?.revoked_at ?? "")).toBeGreaterThan(at?.getTime() ?? Infinity);
    expect(of(lost.kid)?.untrusted_from).toBe(of(lost.kid)?.revoked_at);
    expect(of(next.kid)).toMatchObject({ revoked_at: null, untrusted_from: null });

    expect(await verdict(leaked, after)).toBe("key_revoked");
    expect(await verdict(lost, after)).toBe("key_revoked");
    // announced only: absent until its time (ADR-018 §6), then the same list verifies it
    expect(await verdict(next, after)).toBe("unknown_kid");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 26 * 3_600_000 });
    expect(await verdict(next, after).finally(() => void vi.useRealTimers())).toBe("valid");
    // a copy saved before the revocation cannot know of it: it must be fetched again
    expect(await verdict(leaked, before)).toBe("valid");
    // the reason is not published
    expect(JSON.stringify(after)).not.toMatch(/compromised|lost|reason/);
    expect(await verdict(other, await list(ISS_B), ISS_B)).toBe("valid");
  });

  it("with every key revoked the list still answers", async () => {
    await pgx.adminPool.query("select revoke_receipt_signing_key($1, 'other')", [other.kid]);
    const b = await list(ISS_B);
    expect(b.keys.map((k) => k.status)).toEqual(["revoked"]);
    expect(b.keys[0]?.untrusted_from).toBe(b.keys[0]?.created_at);
    expect(await verdict(other, b, ISS_B)).toBe("key_revoked");
  });
});

// Shared by the tests of this package: a key set of one test key, the list's JWS, and the SDK's verdict.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { canonicalize, verifyEvidencePack } from "@levyrail/sdk";
import type { PackFile, PackList, PackOf } from "../src/index.js";

export const ISS = "https://api.pack.example";
export const ID = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a01";
export const OF: PackOf = { kind: "action", receiptId: ID, audience: "private" };
export const file = (path: string, meaning: PackFile["meaning"], text: string): PackFile => ({
  path,
  meaning,
  data: new TextEncoder().encode(text),
});
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const x = publicKey.export({ format: "jwk" }).x ?? "";
export const kid = `lr-202612-${createHash("sha256").update(Buffer.from(x, "base64url")).digest("hex").slice(0, 8)}`;
export const jwks = { issuer: ISS, keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", kid, x, status: "active" }] }; // prettier-ignore
export const b64 = (s: string) => Buffer.from(s).toString("base64url");
export const signed = (of: PackOf, l: PackList): string => {
  const payload = canonicalize({
    iss: ISS,
    schema: "levyrail.evidence_pack.v1",
    receipt_kind: of.kind,
    receipt_id: of.receiptId,
    audience: of.audience,
    files_sha256: createHash("sha256").update(canonicalize(l.listed)).digest("hex"),
    file_count: String(l.listed.length),
  });
  const input = `${b64(canonicalize({ alg: "EdDSA", kid, typ: "levyrail-pack+jws" }))}.${b64(payload)}`;
  return `${input}.${sign(null, Buffer.from(input), privateKey).toString("base64url")}`;
};
export const verify = (zip: Uint8Array, of: PackOf = OF) =>
  verifyEvidencePack(zip, jwks, {
    expectedKind: of.kind,
    expectedReceiptId: of.receiptId,
    expectedIssuer: ISS,
  });

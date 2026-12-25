// ADR-032 §3.6 and ADR-018 §6 (C10, independent tester): the exact result of a bad header. The attack file
// (verification-receipt-attack.test.ts) accepts any of the three refusals for a header trick; here each
// trick has the one result the ADR gives it, so a verifier that refuses for the wrong reason is red:
// a header that is not exactly {alg, kid, typ} (any other member, a wrong alg or typ, a kid that is not
// a string) is `malformed` at the header step, before any key is looked for; a kid that is a string
// of the kid form that is not listed is `unknown_kid`; the right header over another key's signature is `invalid_signature`.
// The sibling `verification-receipt-attack.test.ts` accepts any of the three refusals for a trick and is merged,
// so it is not edited (rule 9); this file fixes the one result of each, and each is checked three ways (the right key,
// no key listed, another key's signature) because the header step comes before any key is looked for.
// A string kid that is not of the kid form is `malformed`: derived from the kid form of ADR-018a §2.1 and
// "the header is exactly §4", and the Python verifier does the same; if that reading is disputed it needs an ADR line.
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyVerificationReceipt } from "../src/index.js";

const ISSUER = "https://api.levyrail.com";
const KID = "lr-202612-0a1b2c3d";
const ID = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1b01";
const TYP = "levyrail-verification+jws";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const other = generateKeyPairSync("ed25519").privateKey;
const x = (publicKey.export({ format: "jwk" }) as { x: string }).x;
const JWKS = {
  issuer: ISSUER,
  keys: [
    {
      kty: "OKP",
      crv: "Ed25519",
      alg: "EdDSA",
      use: "sig",
      kid: KID,
      x,
      status: "active",
      created_at: "2026-12-01T00:00:00.000Z",
      activated_at: "2026-12-02T00:00:00.000Z",
      retired_at: null,
      revoked_at: null,
      untrusted_from: null,
    },
  ],
};

// RFC 8785 for what a receipt holds
const jcs = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(jcs).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${jcs(o[k])}`)
    .join(",")}}`;
};
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const T = (s: number) => `2026-12-24T12:00:${String(s).padStart(2, "0")}.120Z`;
const PAYLOAD = {
  iss: ISSUER,
  schema: "levyrail.verification_receipt.v1",
  verification_id: ID,
  type: "notion.create_page",
  provider: "notion",
  object_sha256: "5e3f9f6f0c1d2b3a4958677685a4b3c2d1e0f9e8d7c6b5a4938271605f4e3d2c",
  since: "2026-12-24T12:00:00.000Z",
  since_by: "caller",
  expected_sha256: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  verdict: "VERIFIED",
  code: null,
  checks: [{ check: "page_found", result: "pass", checked_at: T(1) }],
  matched_by: "reported",
  failed: null,
  external_sha256: null,
  duplicate_of: null,
  rechecks_of: null,
  tier: "lite",
};
const HEADER = { alg: "EdDSA", kid: KID, typ: TYP };
const jws = (header: unknown, key = privateKey) => {
  const h = b64(jcs(header));
  const p = b64(jcs(PAYLOAD));
  return `${h}.${p}.${Buffer.from(sign(null, Buffer.from(`${h}.${p}`), key)).toString("base64url")}`;
};
const verify = (s: string, jwks: typeof JWKS = JWKS) =>
  verifyVerificationReceipt(s, jwks, { expectedVerificationId: ID });
const NO_KEYS = { ...JWKS, keys: [] };
/** A receipt whose header is the given text, byte for byte (the helper above always writes it canonically). */
const rawJws = (headerBytes: Buffer, key = privateKey) => {
  const h = headerBytes.toString("base64url");
  const p = b64(jcs(PAYLOAD));
  return `${h}.${p}.${Buffer.from(sign(null, Buffer.from(`${h}.${p}`), key)).toString("base64url")}`;
};
const raw = (text: string, key = privateKey) => rawJws(Buffer.from(text), key);
const GOOD = `{"alg":"EdDSA","kid":"${KID}","typ":"${TYP}"}`;

describe("a header that is not exactly {alg, kid, typ} is malformed, before any key is looked for", () => {
  it("the right header is valid (the control)", async () => {
    expect((await verify(jws(HEADER))).result).toBe("valid");
  });

  it.each<[string, Record<string, unknown>]>([
    ["alg none", { ...HEADER, alg: "none" }],
    ["alg HS256", { ...HEADER, alg: "HS256" }],
    ["alg ES256", { ...HEADER, alg: "ES256" }],
    ["alg in lower case", { ...HEADER, alg: "eddsa" }],
    ["no alg", { kid: KID, typ: TYP }],
    ["no typ", { alg: "EdDSA", kid: KID }],
    ["no kid", { alg: "EdDSA", typ: TYP }],
    ["typ of an action receipt", { ...HEADER, typ: "levyrail-receipt+jws" }],
    ["typ in upper case", { ...HEADER, typ: TYP.toUpperCase() }],
    ["typ JWT", { ...HEADER, typ: "JWT" }],
    ["typ with a trailing space", { ...HEADER, typ: `${TYP} ` }],
    ["typ empty", { ...HEADER, typ: "" }],
    ["crit and b64", { ...HEADER, crit: ["b64"], b64: false }],
    ["jku", { ...HEADER, jku: "https://evil.example/jwks.json" }],
    ["jwk", { ...HEADER, jwk: { kty: "OKP", crv: "Ed25519", x } }],
    ["x5u", { ...HEADER, x5u: "https://evil.example/c.pem" }],
    ["cty", { ...HEADER, cty: "JWT" }],
    ["kid as a number", { ...HEADER, kid: 1 }],
    ["kid as an array", { ...HEADER, kid: [KID] }],
    ["kid as null", { ...HEADER, kid: null }],
    ["kid in upper case", { ...HEADER, kid: KID.toUpperCase() }],
    ["kid with a path", { ...HEADER, kid: `../${KID}` }],
    ["kid with month 13", { ...HEADER, kid: "lr-202613-0a1b2c3d" }],
    ["kid empty", { ...HEADER, kid: "" }],
  ])("%s", async (_name, header) => {
    // the header is judged before any key is looked for: the same answer with the right key, with no key
    // listed and with another key's signature
    for (const [jwks, key] of [
      [JWKS, privateKey],
      [NO_KEYS, privateKey],
      [JWKS, other],
    ] as const) {
      const v = await verify(jws(header, key), jwks);
      expect(v.result).toBe("malformed");
      expect(v.payload).toBeUndefined();
      expect(v.untrusted_payload).toBeUndefined();
    }
  });

  // the text of the header, not its meaning: JSON.parse would accept every one of these
  it.each<[string, string]>([
    ["alg twice, the bad one first", `{"alg":"none","alg":"EdDSA","kid":"${KID}","typ":"${TYP}"}`],
    ["kid twice, the bad one first", `{"alg":"EdDSA","kid":"x","kid":"${KID}","typ":"${TYP}"}`],
    ["typ twice, the bad one first", `{"alg":"EdDSA","kid":"${KID}","typ":"JWT","typ":"${TYP}"}`],
    ["members out of order", `{"typ":"${TYP}","kid":"${KID}","alg":"EdDSA"}`],
    ["a space inside", `{"alg": "EdDSA","kid":"${KID}","typ":"${TYP}"}`],
    ["a trailing newline", `${GOOD}\n`],
    ["a leading space", ` ${GOOD}`],
    ["a member name escaped", `{"\\u0061lg":"EdDSA","kid":"${KID}","typ":"${TYP}"}`],
    ["a member name in upper case", `{"ALG":"EdDSA","kid":"${KID}","typ":"${TYP}"}`],
    ["null", "null"],
    ["an empty array", "[]"],
    ["a string", '"x"'],
    ["a number", "1"],
    ["not JSON", "{"],
    ["an empty object", "{}"],
  ])("the header text with %s", async (_name, text) => {
    for (const [jwks, key] of [
      [JWKS, privateKey],
      [NO_KEYS, privateKey],
      [JWKS, other],
    ] as const) {
      const v = await verify(raw(text, key), jwks);
      expect(v.result, text).toBe("malformed");
      expect(v.payload).toBeUndefined();
      expect(v.untrusted_payload).toBeUndefined();
    }
  });

  it("an empty header segment, a header of invalid UTF-8 and a byte order mark are malformed", async () => {
    const p = b64(jcs(PAYLOAD));
    expect((await verify(`.${p}.AAAA`)).result).toBe("malformed");
    expect((await verify(rawJws(Buffer.from([0xff, 0xfe, 0x7b, 0x7d])))).result).toBe("malformed");
    expect((await verify(rawJws(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(GOOD)])))).result).toBe("malformed"); // prettier-ignore
  });
});

describe("a kid that is a string but names no listed key is unknown_kid, never valid", () => {
  it.each([["lr-202612-ffffffff"], ["lr-202601-0a1b2c3d"]])("%s", async (kid) => {
    // the key is looked for before the signature is checked: the answer is the same for a signature by another key
    for (const key of [privateKey, other]) {
      const v = await verify(jws({ ...HEADER, kid }, key));
      expect(v.result).toBe("unknown_kid");
      expect(v.kid).toBe(kid);
      expect(v.payload).toBeUndefined();
      expect(v.untrusted_payload).toBeUndefined();
    }
  });
});

describe("the right header over another key's signature is invalid_signature", () => {
  it("is not valid, not malformed, not unknown_kid", async () => {
    const v = await verify(jws(HEADER, other));
    expect(v.result).toBe("invalid_signature");
    expect(v.payload).toBeUndefined();
    expect(v.untrusted_payload).toBeUndefined();
  });
});

// What a verdict says about the `kid` when the result is `malformed` at the header (C10, independent tester).
// `verification-receipt-header-exact.test.ts` (merged, so not edited, rule 9) pins the result of each bad header; this
// file pins the kid in the verdict. Source: the JSDoc of `SignatureVerdict.kid` ("the header's `kid`, once the header
// is readable") and the shared vectors (tests/contract/fixtures/verification-receipts/jws.json), which give the kid for
// a wrong alg, typ, extra member or byte form. No ADR states the rule in general. That a string kid that is not of the
// kid form of ADR-018a §2.1 is reported as `null` is a derived reading: both verifiers do it, no ADR or shared vector
// says so; if it is disputed it needs an ADR line. A duplicate `kid` member is parser-defined and not pinned here.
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

const BAD = [
  ["alg none", { ...HEADER, alg: "none" }],
  ["alg HS256", { ...HEADER, alg: "HS256" }],
  ["typ of an action receipt", { ...HEADER, typ: "levyrail-receipt+jws" }],
  ["typ JWT", { ...HEADER, typ: "JWT" }],
  ["crit and b64", { ...HEADER, crit: ["b64"], b64: false }],
  ["jku", { ...HEADER, jku: "https://evil.example/jwks.json" }],
  ["cty", { ...HEADER, cty: "JWT" }],
] as const;
const NOT_A_KID = [
  ["kid as a number", { ...HEADER, kid: 1 }],
  ["kid as an array", { ...HEADER, kid: [KID] }],
  ["kid as null", { ...HEADER, kid: null }],
  ["kid in upper case", { ...HEADER, kid: KID.toUpperCase() }],
  ["kid with a path", { ...HEADER, kid: `../${KID}` }],
  ["kid with month 13", { ...HEADER, kid: "lr-202613-0a1b2c3d" }],
  ["kid empty", { ...HEADER, kid: "" }],
] as const;
// the same answer whatever the key set holds and whoever signed
const SETUPS = [
  [JWKS, privateKey],
  [NO_KEYS, privateKey],
  [JWKS, other],
] as const;

/** A malformed verdict that carries the expected kid and no payload of either kind, in every key setup. */
const expectMalformed = async (
  text: string | ((jwks: typeof JWKS, key: typeof privateKey) => string),
  kid: string | null,
  label: string,
) => {
  for (const [jwks, key] of SETUPS) {
    const v = await verify(typeof text === "string" ? text : text(jwks, key), jwks);
    expect([v.result, v.kid], label).toEqual(["malformed", kid]);
    expect(v.payload).toBeUndefined();
    expect(v.untrusted_payload).toBeUndefined();
  }
};

describe("the kid of a verdict that is malformed at the header", () => {
  it.each(BAD)("%s: the header's own kid is reported", async (_name, header) => {
    await expectMalformed((_jwks, key) => jws(header, key), KID, _name);
  });

  it.each([...NOT_A_KID, ["no kid member", { alg: "EdDSA", typ: TYP }] as const])(
    "%s: no kid is reported",
    async (_name, header) => {
      await expectMalformed((_jwks, key) => jws(header, key), null, _name);
    },
  );

  it("an unlisted kid with a wrong typ is malformed, not unknown_kid, and keeps its kid", async () => {
    const unlisted = "lr-202612-ffffffff";
    await expectMalformed(
      (_j, key) => jws({ ...HEADER, kid: unlisted, typ: "JWT" }, key),
      unlisted,
      "unlisted",
    );
  });

  it("control: the same unlisted kid with the right header is unknown_kid and keeps its kid", async () => {
    const unlisted = "lr-202612-ffffffff";
    const u = await verify(jws({ ...HEADER, kid: unlisted }));
    expect([u.result, u.kid]).toEqual(["unknown_kid", unlisted]);
  });

  it("the byte form of the header is part of the check, and the kid is still reported", async () => {
    // the right members in the wrong order, and with a space: not the RFC 8785 form
    for (const text of [
      `{"kid":"${KID}","alg":"EdDSA","typ":"${TYP}"}`,
      `{"alg": "EdDSA","kid":"${KID}","typ":"${TYP}"}`,
      `{"alg":"EdDSA","alg":"none","kid":"${KID}","typ":"${TYP}"}`,
      `{"alg":"EdDSA","kid":"${KID}","typ":"JWT","typ":"${TYP}"}`,
    ])
      await expectMalformed((_j, key) => raw(text, key), KID, text);
    expect((await verify(raw(GOOD))).result).toBe("valid");
  });

  it("a header that cannot be read reports no kid", async () => {
    const p = b64(jcs(PAYLOAD));
    const sig = Buffer.alloc(64).toString("base64url");
    const cases: [string, string][] = [
      ["a header that is not JSON", raw("{")],
      ["a header that is null", raw("null")],
      ["a header that is an array", raw("[]")],
      [
        "a byte order mark before a good header",
        rawJws(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(GOOD)])),
      ],
      ["invalid UTF-8", rawJws(Buffer.from([0xff, 0xfe, 0x7b, 0x7d]))],
      [
        "a kid only inside a nested member",
        raw(`{"alg":"EdDSA","typ":"${TYP}","x":{"kid":"${KID}"}}`),
      ],
      ["four segments", `${b64(GOOD)}.${p}.${sig}.${sig}`],
      ["two segments", `${b64(GOOD)}.${p}`],
      ["a header that is not base64url", `!!!.${p}.${sig}`],
    ];
    for (const [label, text] of cases) await expectMalformed(text, null, label);
  });
});

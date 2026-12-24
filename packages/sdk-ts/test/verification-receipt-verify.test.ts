// verifyVerificationReceipt (ADR-032 §3.6) against the shared vectors of
// tests/contract/fixtures/verification-receipts/ (TEST KEYS only, made by generate.py), which the
// Python SDK also passes. The two kinds never cross: each entry point refuses the other's JWS.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyReceipt, verifyVerificationReceipt } from "../src/index.js";

interface Case {
  readonly name: string;
  readonly jws: string;
  readonly jwks: string;
  readonly expected_issuer: string;
  readonly expected_verification_id: string;
  readonly expected: { readonly result: string; readonly kid: string | null };
}
const vectors = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/verification-receipts/jws.json", import.meta.url),
    "utf8",
  ),
) as {
  jwks: Record<string, { issuer: string; keys: Record<string, unknown>[] }>;
  cases: Case[];
  payload: Record<string, unknown>;
};
const main = vectors.jwks["main"];
const good = vectors.cases[0];
if (main === undefined || good === undefined) throw new Error("jws.json is missing its base case");

describe("verifyVerificationReceipt (ADR-032 §3.6)", () => {
  it.each(vectors.cases)("$name → $expected.result", async (c) => {
    const v = await verifyVerificationReceipt(c.jws, vectors.jwks[c.jwks], {
      expectedIssuer: c.expected_issuer,
      expectedVerificationId: c.expected_verification_id,
    });
    expect({ result: v.result, kid: v.kid }).toEqual(c.expected);
    if (v.result === "valid" || v.result === "valid_key_retired") {
      expect(v.payload?.iss).toBe(c.expected_issuer);
      expect(v.payload?.verification_id).toBe(c.expected_verification_id);
      expect(v.untrusted_payload).toBeUndefined();
    } else {
      expect(v.payload).toBeUndefined();
      const untrusted = v.result === "key_revoked" || v.result === "wrong_issuer";
      expect(v.untrusted_payload !== undefined, c.name).toBe(untrusted);
    }
  });

  it("returns the payload as signed, and the production issuer by default", async () => {
    const v = await verifyVerificationReceipt(good.jws, main);
    expect(v.result).toBe("valid");
    expect(v.payload).toEqual(vectors.payload);
  });

  it("without an expected id, another verification's receipt is still checked as signed", async () => {
    const other = vectors.cases.find((c) => c.name === "another verification's receipt");
    expect((await verifyVerificationReceipt(String(other?.jws), main)).result).toBe("valid");
  });

  it("verifyReceipt refuses every verification receipt at the header (malformed)", async () => {
    for (const c of vectors.cases.filter((c) => c.expected.result.startsWith("valid")))
      expect((await verifyReceipt(c.jws, vectors.jwks[c.jwks])).result, c.name).toBe("malformed");
  });

  it("refuses what is not a JWKS or not a JWS, without throwing", async () => {
    for (const jwks of [null, {}, { keys: "x" }])
      expect((await verifyVerificationReceipt(good.jws, jwks)).result).toBe("unknown_kid");
    for (const jws of ["", "a.b", "a.b.c", "x".repeat(22030), 1 as unknown as string])
      expect((await verifyVerificationReceipt(jws, main)).result).toBe("malformed");
  });
});

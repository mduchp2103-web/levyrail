// verifyReceipt (ADR-018 §6) against the shared JWS vectors of tests/contract/fixtures/signed-receipts/
// (TEST KEYS only, made by generate_jws.py), which the Python SDK will also pass.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LEVYRAIL_ISSUER, verifyReceipt } from "../src/index.js";

interface Case {
  readonly name: string;
  readonly jws: string;
  readonly jwks: string;
  readonly expected_issuer: string;
  readonly expected: { readonly result: string; readonly kid: string | null };
}
const vectors = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/signed-receipts/jws.json", import.meta.url),
    "utf8",
  ),
) as { jwks: Record<string, { issuer: string; keys: Record<string, unknown>[] }>; cases: Case[] };
const main = vectors.jwks["main"];
const good = vectors.cases[0];
if (main === undefined || good === undefined) throw new Error("jws.json is missing its base case");

describe("verifyReceipt (ADR-018 §6)", () => {
  it.each(vectors.cases)("$name → $expected.result", async (c) => {
    const v = await verifyReceipt(c.jws, vectors.jwks[c.jwks], {
      expectedIssuer: c.expected_issuer,
    });
    expect({ result: v.result, kid: v.kid }).toEqual(c.expected);
    // The payload is returned only for a signature that counts; otherwise at most as untrusted.
    if (v.result === "valid" || v.result === "valid_key_retired") {
      expect(v.payload?.iss).toBe(c.expected_issuer);
      expect(v.untrusted_payload).toBeUndefined();
    } else {
      expect(v.payload).toBeUndefined();
      // Only a signature that checked out, with a payload in form, carries the untrusted payload.
      const untrusted = v.result === "key_revoked" || v.result === "wrong_issuer";
      expect(v.untrusted_payload !== undefined, c.name).toBe(untrusted);
    }
  });

  it("expects the production issuer unless told otherwise", async () => {
    expect(LEVYRAIL_ISSUER).toBe("https://api.levyrail.com");
    expect((await verifyReceipt(good.jws, main)).result).toBe("valid");
    expect((await verifyReceipt(good.jws, main, null)).result).toBe("valid");
  });

  it("refuses what is not a JWKS or not a JWS, without throwing", async () => {
    for (const jwks of [null, {}, { keys: "x" }, { issuer: LEVYRAIL_ISSUER, keys: [null] }])
      expect((await verifyReceipt(good.jws, jwks)).result).toBe("unknown_kid");
    for (const jws of ["", "a.b", "a.b.c", "x".repeat(22030), 1 as unknown as string])
      expect((await verifyReceipt(jws, main)).result).toBe("malformed");
  });

  it("treats a kid listed twice, or a key of the wrong length, as absent", async () => {
    const key = main.keys[0] as Record<string, unknown>;
    const twice = { ...main, keys: [key, key] };
    expect((await verifyReceipt(good.jws, twice)).result).toBe("unknown_kid");
    const short = { ...main, keys: [{ ...key, x: String(key["x"]).slice(0, 42) }] };
    expect((await verifyReceipt(good.jws, short)).result).toBe("unknown_kid");
    // An oversized x is refused before it is decoded, without an error.
    const huge = { ...main, keys: [{ ...key, x: "A".repeat(200_000) }] };
    expect((await verifyReceipt(good.jws, huge)).result).toBe("unknown_kid");
    const noAlg = { ...main, keys: [{ ...key, alg: "ES256" }] };
    expect((await verifyReceipt(good.jws, noAlg)).result).toBe("unknown_kid");
  });

  it("does not trust a JWKS without an issuer", async () => {
    const bare = { keys: main.keys };
    expect((await verifyReceipt(good.jws, bare)).result).toBe("wrong_issuer");
  });
});

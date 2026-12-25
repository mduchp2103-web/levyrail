// verifyConfirmation (ADR-034 §3.3, ADR-018 §2 as amended by the signing amendment) against the
// shared vectors of tests/contract/fixtures/confirmations/ (TEST KEYS only, made by generate.py),
// which the Python verifier is checked against too. Each kind refuses the others at the header.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyConfirmation, verifyReceipt, verifyVerificationReceipt } from "../src/index.js";

interface Case {
  readonly name: string;
  readonly jws: string;
  readonly jwks: string;
  readonly expected_issuer: string;
  readonly expected_confirmation_id: string;
  readonly expected: { readonly result: string; readonly kid: string | null };
}
const vectors = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/confirmations/jws.json", import.meta.url),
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
const id = { expectedConfirmationId: good.expected_confirmation_id };

describe("verifyConfirmation (ADR-034 §3.3)", () => {
  it.each(vectors.cases)("$name → $expected.result", async (c) => {
    const v = await verifyConfirmation(c.jws, vectors.jwks[c.jwks], {
      expectedIssuer: c.expected_issuer,
      expectedConfirmationId: c.expected_confirmation_id,
    });
    expect({ result: v.result, kid: v.kid }).toEqual(c.expected);
    expect(v.status_not_checked).toBe(true);
    if (v.result === "valid" || v.result === "valid_key_retired") {
      expect(v.payload?.iss).toBe(c.expected_issuer);
      expect(v.payload?.confirmation_id).toBe(c.expected_confirmation_id);
      expect(v.untrusted_payload).toBeUndefined();
    } else {
      expect(v.payload).toBeUndefined();
      const untrusted = v.result === "key_revoked" || v.result === "wrong_issuer";
      expect(v.untrusted_payload !== undefined, c.name).toBe(untrusted);
    }
  });

  it("returns the payload as signed, and the production issuer by default", async () => {
    const v = await verifyConfirmation(good.jws, main, id);
    expect(v.result).toBe("valid");
    expect(v.payload).toEqual(vectors.payload);
  });

  it("a withdrawal is valid as well: only payload.withdraws tells it from a confirmation", async () => {
    const c = vectors.cases.find((x) => x.name === "valid: a withdrawal");
    if (c === undefined) throw new Error("jws.json has no withdrawal");
    const v = await verifyConfirmation(c.jws, main, {
      expectedConfirmationId: c.expected_confirmation_id,
    });
    expect([v.result, typeof v.payload?.withdraws]).toEqual(["valid", "string"]);
    expect((await verifyConfirmation(good.jws, main, id)).payload?.withdraws).toBeNull();
  });

  it("requires the expected confirmation id (as the Python verifier does)", async () => {
    for (const o of [undefined, null, {}, { expectedConfirmationId: 1 }])
      await expect(
        verifyConfirmation(good.jws, main, o as unknown as { expectedConfirmationId: string }),
      ).rejects.toThrow(TypeError);
  });

  it("the other verifiers refuse every confirmation at the header (malformed)", async () => {
    for (const c of vectors.cases.filter((c) => c.expected.result.startsWith("valid"))) {
      expect((await verifyReceipt(c.jws, vectors.jwks[c.jwks])).result, c.name).toBe("malformed");
      const v = await verifyVerificationReceipt(c.jws, vectors.jwks[c.jwks], {
        expectedVerificationId: c.expected_confirmation_id,
      });
      expect(v.result, c.name).toBe("malformed");
    }
  });

  it("refuses what is not a JWKS or not a JWS, without throwing", async () => {
    for (const jwks of [null, {}, { keys: "x" }])
      expect((await verifyConfirmation(good.jws, jwks, id)).result).toBe("unknown_kid");
    for (const jws of ["", "a.b", "a.b.c", "x".repeat(22037), 1 as unknown as string])
      expect((await verifyConfirmation(jws, main, id)).result).toBe("malformed");
  });
});

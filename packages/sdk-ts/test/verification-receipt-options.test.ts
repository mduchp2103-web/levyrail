// verifyVerificationReceipt reads each option once, so a getter cannot answer one value to the id
// check and another to the issuer check (C13 on #2157).
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { verifyVerificationReceipt } from "../src/index.js";

const vectors = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/verification-receipts/jws.json", import.meta.url),
    "utf8",
  ),
) as {
  jwks: Record<string, unknown>;
  cases: { jws: string; expected_issuer: string; expected_verification_id: string }[];
};
const good = vectors.cases[0];
if (good === undefined) throw new Error("jws.json is missing its base case");

it("reads expectedVerificationId and expectedIssuer once each", async () => {
  const reads = { id: 0, issuer: 0 };
  const options = {
    get expectedVerificationId() {
      reads.id += 1;
      return good.expected_verification_id;
    },
    get expectedIssuer() {
      reads.issuer += 1;
      return good.expected_issuer;
    },
  };
  expect((await verifyVerificationReceipt(good.jws, vectors.jwks["main"], options)).result).toBe(
    "valid",
  );
  expect(reads).toEqual({ id: 1, issuer: 1 });
});

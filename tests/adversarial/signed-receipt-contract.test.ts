import { readFileSync } from "node:fs";
import { verifyReceiptSignatures } from "../../packages/sdk-ts/src/index.js";
import { describe, expect, it } from "vitest";

const fixture = "../contract/fixtures/signed-receipts/";
const { cases } = JSON.parse(
  readFileSync(new URL(fixture + "receipts.json", import.meta.url), "utf8"),
) as {
  cases: {
    name: string;
    receipt: Record<string, unknown>;
    jwks: string;
    expected_issuer: string;
  }[];
};
const { jwks } = JSON.parse(
  readFileSync(new URL(fixture + "jws.json", import.meta.url), "utf8"),
) as { jwks: Record<string, unknown> };

// The SDK tests cover the complete verdict table. These cases also check the execution
// and verification status that a consumer actually receives with the verdict.
describe("signed receipt versions (ADR-018)", () => {
  it.each([
    {
      name: "reason set, v1 UNKNOWN under a receipt showing SUCCEEDED",
      result: "older_version_signed",
      execution: "UNKNOWN",
      verification: "VERIFIED",
    },
    {
      name: "a public receipt of a FAILED action shown as such",
      result: "valid",
      execution: "FAILED",
      verification: "FAILED",
    },
  ])("retains the signed statuses in $name", async ({ name, result, execution, verification }) => {
    const vector = cases.find((entry) => entry.name === name);
    if (vector === undefined) throw new Error(`Missing receipt vector: ${name}`);
    await expect(
      verifyReceiptSignatures(vector.receipt, jwks[vector.jwks], {
        expectedIssuer: vector.expected_issuer,
      }),
    ).resolves.toMatchObject({
      result,
      receipt_version: 1,
      payload: { execution: { status: execution }, verification: { status: verification } },
    });
  });

  it.todo(
    "#1317 compares shared offline signature and receipt verdicts when the Python verifier ships",
  );
});

// See the SDK verdict, receipt projection, worker signing job and critical receipt suites
// for the existing format, tenant, lifecycle and retry coverage.
describe("signed receipt coverage still pending (ADR-018 and ADR-018a)", () => {
  it.todo(
    "#1317 checks published response and payload allowlists across adapter types when their signed receipt projections ship",
  );
  it.todo(
    "#1316 checks private-key redaction across readiness and crash output when the complete process fixture is available",
  );
});

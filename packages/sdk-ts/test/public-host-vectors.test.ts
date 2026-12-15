// The SDK's copy of the public-host rule (spec §6.6), on the vectors that define it:
// tests/contract/fixtures/signed-receipts/public-host.json (issue #1394). A signed payload carries
// the host the rule shows, so the SDK accepts exactly the shown hosts, and refuses every input the
// rule changes (a port) or leaves out.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkSignedReceiptPayload } from "../src/index.js";

interface Vector {
  input: string | null;
  public: string | null;
  why: string;
}
const file = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/signed-receipts/public-host.json", import.meta.url),
    "utf8",
  ),
) as { minimum: number; vectors: Vector[] };
const AGREED_MINIMUM = 100;

const payload = (host: string): unknown => ({
  iss: "https://api.levyrail.com",
  schema: "levyrail.signed_receipt.v1",
  action_id: "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a01",
  receipt_version: 1,
  type: "cms.publish_post",
  snapshot: { hash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" },
  target: { host },
  execution: { status: "SUCCEEDED", closed_at: "2026-12-16T14:00:00.000Z" },
  verification: {
    status: "VERIFIED",
    evidence_level: "verified",
    checks: [{ check: "post_status", result: "pass", checked_at: "2026-12-16T14:00:05.120Z" }],
  },
});
const accepts = (host: string): boolean => checkSignedReceiptPayload(payload(host)).ok;

describe("the SDK's public-host rule on the shared vectors (issue #1394)", () => {
  it("has at least the agreed minimum of vectors", () => {
    expect(file.minimum).toBeGreaterThanOrEqual(AGREED_MINIMUM);
    expect(file.vectors.length).toBeGreaterThanOrEqual(file.minimum);
    expect(new Set(file.vectors.map((v) => v.input)).size).toBe(file.vectors.length);
    expect(new Set(file.vectors.map((v) => v.public === null))).toEqual(new Set([true, false]));
    for (const v of file.vectors) {
      expect(Object.keys(v).sort()).toEqual(["input", "public", "why"]);
      expect(v.input === null || typeof v.input === "string").toBe(true);
      expect(v.public === null || typeof v.public === "string").toBe(true);
    }
  });

  it.each(file.vectors)("$input: $why", (v) => {
    if (v.public !== null) expect(accepts(v.public)).toBe(true);
    if (v.input !== null) expect(accepts(v.input)).toBe(v.input === v.public);
  });
});

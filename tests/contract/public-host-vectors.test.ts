// The public-host rule of spec §6.6 is defined by the vectors of
// fixtures/signed-receipts/public-host.json (issue #1394). This test runs every vector through the
// API's projection of the public receipt, which applies the rule today, and through the
// contract's `PublicHost`. The SDKs, and the planned SQL function `receipt_public_host`, must run
// the same file.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type ActionReceiptV1, PublicHost } from "../../packages/contracts/src/api/index.js";
import { projectPublicReceipt } from "../../apps/api/src/public-receipt.js";

interface Vector {
  input: string | null;
  public: string | null;
  why: string;
}
const file = JSON.parse(
  readFileSync(new URL("./fixtures/signed-receipts/public-host.json", import.meta.url), "utf8"),
) as { minimum: number; vectors: Vector[] };
/** Emptying the file, or lowering its minimum, must not turn the copies' tests green. */
const AGREED_MINIMUM = 100;

const T = "2026-12-10T10:00:00Z";
/**
 * A verified, public generic receipt naming `host`: only the fields the projection reads. It is
 * cast, not parsed with `ActionReceiptV1`, because the private contract already refuses most of
 * the inputs that the rule leaves out; the projection must still leave them out on its own.
 */
const genericReceipt = (host: string | null): ActionReceiptV1 =>
  ({
    action_id: "01900000-0000-7000-8000-0000000000aa",
    type: "http.request",
    sandbox: false,
    evidence_level: "verified",
    snapshot: { hash: "a".repeat(64), erased_at: null, content: {} },
    authorization: { status: "AUTHORIZED", approval: null },
    execution: { status: "SUCCEEDED", closed_at: T },
    verification: {
      status: "VERIFIED",
      results: [
        {
          check: "http_check",
          result: "pass",
          checked_at: T,
          evidence: { address_class: "public" },
        },
      ],
    },
    target: host === null ? { kind: "generic" } : { kind: "generic", host },
  }) as unknown as ActionReceiptV1;

describe("the public-host vectors (spec §6.6, issue #1394)", () => {
  it("hold at least the agreed minimum, distinct, with both answers", () => {
    expect(file.minimum).toBeGreaterThanOrEqual(AGREED_MINIMUM);
    expect(file.vectors.length).toBeGreaterThanOrEqual(file.minimum);
    expect(new Set(file.vectors.map((v) => v.input)).size).toBe(file.vectors.length);
    expect(new Set(file.vectors.map((v) => v.public === null))).toEqual(new Set([true, false]));
  });

  it.each(file.vectors)("has the shape input, public, why: $why", (v) => {
    expect(Object.keys(v).sort()).toEqual(["input", "public", "why"]);
    expect(v.input === null || typeof v.input === "string").toBe(true);
    expect(v.public === null || typeof v.public === "string").toBe(true);
    expect(typeof v.why).toBe("string");
  });

  it.each(file.vectors)("$input: $why", (v) => {
    const out = projectPublicReceipt(genericReceipt(v.input));
    expect(out).not.toBeNull();
    expect(out?.target?.host ?? null).toBe(v.public);
    // what is shown is a public host under the contract, and the rule keeps it as it is
    if (v.public !== null) {
      expect(PublicHost.safeParse(v.public).success).toBe(true);
      expect(projectPublicReceipt(genericReceipt(v.public))?.target?.host).toBe(v.public);
    }
    if (v.input !== null) expect(PublicHost.safeParse(v.input).success).toBe(v.input === v.public);
  });
});

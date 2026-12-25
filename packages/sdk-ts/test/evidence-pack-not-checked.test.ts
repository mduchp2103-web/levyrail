// `not_checked` of verifyEvidencePackProofs (ADR-034 §4.2) against the shared vectors: which files
// nobody checked is part of the answer, and every SDK gives the same one (issue #2389).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyEvidencePackProofs, type EvidencePackKind } from "../src/index.js";

interface Case {
  readonly name: string;
  readonly pack: string;
  readonly jwks: string;
  readonly expected_issuer: string;
  readonly expected_kind: EvidencePackKind;
  readonly expected_receipt_id: string;
  readonly not_checked: readonly string[] | null;
}
const vectors = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/evidence-packs/packs.json", import.meta.url),
    "utf8",
  ),
) as { jwks: Record<string, unknown>; cases: Case[] };

describe("the files a pack's proofs step did not check (ADR-034 §4.2)", () => {
  it.each(vectors.cases)("$name", async (c) => {
    const { not_checked } = await verifyEvidencePackProofs(
      Buffer.from(c.pack, "base64"),
      vectors.jwks[c.jwks],
      {
        expectedKind: c.expected_kind,
        expectedReceiptId: c.expected_receipt_id,
        expectedIssuer: c.expected_issuer,
      },
    );
    expect(not_checked && [...not_checked].sort()).toEqual(c.not_checked);
  });

  it("the vectors hold each kind of file on both sides", () => {
    const names = vectors.cases.flatMap((c) => c.not_checked ?? []);
    for (const kind of [
      /^receipt\.json$/,
      /^receipt\.jws$/,
      /^confirmations\/.+\.jws$/,
      /^anchors\/.+\.json$/,
      /^anchors\/.+\.root$/,
      /^anchors\/.+\.tst$/,
      /^rechecks\/.+\.jws$/,
    ])
      expect(names.some((n) => kind.test(n))).toBe(true);
  });
});

// `not_checked` of verifyEvidencePackProofs (ADR-034 §4.2) against the shared vectors: which files
// nobody checked is part of the answer. Issue #2389 adds the same list to the Python SDK.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { verifyEvidencePackProofs, type EvidencePackKind } from "../src/index.js";
import { openPack } from "../src/pack/zip.js";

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

  it("the vectors hold each kind of file unread, and checked where a step can check it", () => {
    const sides = { unread: new Set<string>(), checked: new Set<string>() };
    for (const c of vectors.cases) {
      if (c.not_checked === null) continue;
      const pack = openPack(new Uint8Array(Buffer.from(c.pack, "base64")));
      if (typeof pack === "string") throw new Error(pack);
      for (const name of pack.names) {
        const kind = name.replace(/\/.+(?=\.)/, "/*");
        sides[c.not_checked.includes(name) ? "unread" : "checked"].add(kind);
      }
    }
    const either = ["receipt.jws", "confirmations/*.jws", "anchors/*.json", "anchors/*.root"];
    const never = ["receipt.json", "anchors/*.tst", "rechecks/*.jws", "rechecks/*.json"];
    expect([...sides.unread]).toEqual(expect.arrayContaining([...either, ...never]));
    expect([...sides.checked].filter((k) => !k.startsWith("manifest.")).sort()).toEqual(
      either.sort(),
    );
  });
});

// verifyEvidencePack and verifyEvidencePackProofs (ADR-034 §4.2, §4.4) against the shared vectors of
// tests/contract/fixtures/evidence-packs/ (TEST KEYS only, made by generate.py), which the Python
// verifiers can be checked against too.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  verifyEvidencePack,
  verifyEvidencePackProofs,
  type EvidencePackKind,
} from "../src/index.js";

interface Case {
  readonly name: string;
  readonly pack: string;
  readonly jwks: string;
  readonly expected_issuer: string;
  readonly expected_kind: EvidencePackKind;
  readonly expected_receipt_id: string;
  readonly expected: {
    readonly result: string;
    readonly audience: string | null;
    readonly signature: string | null;
    readonly proofs: unknown;
  };
}
const vectors = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/evidence-packs/packs.json", import.meta.url),
    "utf8",
  ),
) as { jwks: Record<string, unknown>; cases: Case[] };

describe("the shared evidence pack vectors (ADR-034 §4.2)", () => {
  it.each(vectors.cases)("$name → $expected.result", async (c) => {
    const pack = Buffer.from(c.pack, "base64");
    const options = {
      expectedKind: c.expected_kind,
      expectedReceiptId: c.expected_receipt_id,
      expectedIssuer: c.expected_issuer,
    };
    const v = await verifyEvidencePack(pack, vectors.jwks[c.jwks], options);
    const p = await verifyEvidencePackProofs(pack, vectors.jwks[c.jwks], options);
    expect(p.pack).toEqual(v);
    const proofs = p.signatures && {
      signatures: p.signatures.map((s) => s.result),
      anchors: p.anchors,
      confirmations: p.confirmations?.map(({ verdict, ...rest }) => ({
        ...rest,
        result: verdict.result,
      })),
    };
    expect({
      result: v.result,
      audience: v.audience,
      signature: v.signature?.result ?? null,
      proofs,
    }).toEqual(c.expected);
    // A payload is given only for a pass, and the files only for a list that holds.
    const pass = v.result === "valid" || v.result === "valid_key_retired";
    expect(v.payload !== undefined).toBe(pass);
    expect(v.files !== undefined).toBe(pass || v.result === "unsigned");
    for (const x of [p.signatures, p.anchors, p.confirmations, p.not_checked])
      expect(x !== null).toBe(v.files !== undefined);
  });
});

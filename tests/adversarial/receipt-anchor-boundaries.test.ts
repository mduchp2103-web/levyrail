import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  inclusionPath,
  leafHash,
  rootFromInclusionPath,
  treeHash,
} from "../../packages/sdk-ts/src/anchor/merkle.js";
import { verifyAnchorProof } from "../../packages/sdk-ts/src/index.js";

const encode = (input: string) => new TextEncoder().encode(input);
const digest = (...parts: readonly Uint8Array[]) =>
  createHash("sha256").update(Buffer.concat(parts)).digest();

describe("receipt anchor proof boundaries (ADR-023 §2 and §4.2)", () => {
  it.each([
    { name: "one leaf", values: ["leaf"] },
    {
      name: "three leaves with duplicate contents",
      values: ["same leaf", "same leaf", "third leaf"],
    },
  ])("verifies every position in a tree of $name", async ({ values }) => {
    const leaves = await Promise.all(values.map((value) => leafHash(encode(value))));
    const root = await treeHash(leaves);
    for (const [index, leaf] of leaves.entries()) {
      const path = await inclusionPath(index, leaves);
      expect(await rootFromInclusionPath(leaf, index, leaves.length, path)).toEqual(root);
    }
  });

  it("verifies the maximum proof depth and rejects an additional node", async () => {
    const kid = "lr-202612-00000000";
    const jws = [JSON.stringify({ kid }), JSON.stringify({ receipt_version: 1 }), "fixture"]
      .map((part) => Buffer.from(part).toString("base64url"))
      .join(".");
    const salt = Buffer.alloc(32, 1);
    const siblings = Array.from({ length: 20 }, (_, index) => digest(encode(`sibling-${index}`)));
    let root = digest(Uint8Array.of(0), salt, encode(jws));
    for (const sibling of siblings) root = digest(Uint8Array.of(1), root, sibling);
    const anchor = {
      schema: "levyrail.receipt_anchor.v1",
      receipt_version: 1,
      kid,
      period: "2026-12-18",
      tree_size: 2 ** 20,
      leaf_index: 0,
      salt: salt.toString("hex"),
      path: siblings.map((sibling) => sibling.toString("hex")),
      root: root.toString("hex"),
      chains: [
        { chain: "eip155:84532", status: "pending", tx: null, block: null, block_time: null },
      ],
    };
    await expect(verifyAnchorProof(jws, anchor)).resolves.toMatchObject({ result: "included" });
    await expect(
      verifyAnchorProof(jws, { ...anchor, path: [...anchor.path, anchor.root] }),
    ).resolves.toEqual({ result: "malformed" });
  });

  it.todo(
    "#1364 §5.4 pauses sending after a published address changes when live configuration reload is supported",
  );
  it.todo(
    "#1364 §5.3 preserves one batch root across a recovered Solana attempt in the full worker loop when reconciliation wiring is available",
  );
  it.todo(
    "#1364 §4.1 keeps proof neighbors private and exposes no batch listing when the API projects anchors",
  );
});

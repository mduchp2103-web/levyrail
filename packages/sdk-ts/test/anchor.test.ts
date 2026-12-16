// The Merkle tree of RFC 9162 §2.1 and verifyAnchorProof (ADR-023 §2.2, §4.2, §9 items 1 and 2):
// the Certificate Transparency reference data (transparency-dev/merkle `testonly`), every index of
// trees of 1 to 65 leaves, and the shared vectors of tests/contract/fixtures/receipt-anchors/, which
// the Python SDK also passes.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  inclusionPath,
  inclusionPathLength,
  leafHash,
  nodeHash,
  rootFromInclusionPath,
  treeHash,
  verifyAnchorProof,
} from "../src/index.js";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const bytes = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, "hex"));

// transparency-dev/merkle testonly/constants.go: LeafInputs, RootHashes and NodeHashes (RFC 6962)
const CT_LEAVES = [
  "",
  "00",
  "10",
  "2021",
  "3031",
  "40414243",
  "5051525354555657",
  "606162636465666768696a6b6c6d6e6f",
].map(bytes);
const CT_ROOTS = [
  "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
  "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
  "aeb6bcfe274b70a14fb067a5e5578264db0fa9b51af5e0ba159158f329e06e77",
  "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
  "4e3bbb1f7b478dcfe71fb631631519a3bca12c9aefca1612bfce4c13a86264d4",
  "76e67dadbcdf1e10e1b74ddc608abd2f98dfb16fbce75277b5232a127f2087ef",
  "ddb89be403809e325750d3d263cd78929c2942b7942a34b77e122c9594a74c8c",
  "5dc9da79a70659a9ad559cb701ded9a2ab9d823aad2f4960cfe370eff4604328",
];
const CT_NODES = [
  [
    "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d",
    "96a296d224f285c67bee93c30f8a309157f0daa35dc5b87e410b78630a09cfc7",
    "0298d122906dcfc10892cb53a73992fc5b9f493ea4c9badb27b791b4127a7fe7",
    "07506a85fd9dd2f120eb694f86011e5bb4662e5c415a62917033d4a9624487e7",
    "bc1a0643b12e4d2d7c77918f44e0f4f79a838b6cf9ec5b5c283e1f4d88599e6b",
    "4271a26be0d8a84f0bd54c8c302e7cb3a3b5d1fa6780a40bcce2873477dab658",
    "b08693ec2e721597130641e8211e7eedccb4c26413963eee6c1e2ed16ffb1a5f",
    "46f6ffadd3d06a09ff3c5860d2755c8b9819db7df44251788c7d8e3180de8eb1",
  ],
  [
    "fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125",
    "5f083f0a1a33ca076a95279832580db3e0ef4584bdff1f54c8a360f50de3031e",
    "0ebc5d3437fbe2db158b9f126a1d118e308181031d0a949f8dededebc558ef6a",
    "ca854ea128ed050b41b35ffc1b87b8eb2bde461e9e3b5596ece6b9d5975a0ae0",
  ],
  [
    "d37ee418976dd95753c1c73862b9398fa2a2cf9b4ff0fdfe8b30cd95209614b7",
    "6b47aaf29ee3c2af9af889bc1fb9254dabd31177f16232dd6aab035ca39bf6e4",
  ],
];

describe("RFC 9162 Merkle tree", () => {
  it("gives the Certificate Transparency reference hashes", async () => {
    const leaves = await Promise.all(CT_LEAVES.map(leafHash));
    expect(leaves.map(hex)).toEqual(CT_NODES[0]);
    for (let n = 1; n <= 8; n++)
      expect(hex(await treeHash(leaves.slice(0, n))), String(n)).toBe(CT_ROOTS[n - 1]);
  });

  it("gives the reference inclusion paths of the complete tree of 8", async () => {
    const leaves = await Promise.all(CT_LEAVES.map(leafHash));
    for (let i = 0; i < 8; i++) {
      const want = [CT_NODES[0]?.[i ^ 1], CT_NODES[1]?.[(i >> 1) ^ 1], CT_NODES[2]?.[(i >> 2) ^ 1]];
      expect((await inclusionPath(i, leaves)).map(hex), String(i)).toEqual(want);
    }
  });

  it("verifies every index of trees of 1 to 65 leaves, and refuses a path of another length", async () => {
    // about 90 000 SHA-256 calls through Web Crypto: seconds on a loaded machine
    const all = await Promise.all(
      Array.from({ length: 65 }, (_, i) => leafHash(Uint8Array.of(i, i >> 8))),
    );
    for (let size = 1; size <= 65; size++) {
      const leaves = all.slice(0, size);
      const root = hex(await treeHash(leaves));
      for (let i = 0; i < size; i++) {
        const path = await inclusionPath(i, leaves);
        expect(path.length).toBe(inclusionPathLength(i, size));
        const leaf = leaves[i] as Uint8Array;
        expect(hex((await rootFromInclusionPath(leaf, i, size, path)) ?? new Uint8Array())).toBe(
          root,
        );
        if (path.length > 0)
          expect(await rootFromInclusionPath(leaf, i, size, path.slice(1))).toBeNull();
        expect(await rootFromInclusionPath(leaf, i, size, [...path, leaf])).toBeNull();
        if (path.length >= 2) {
          const swapped = [path[1], path[0], ...path.slice(2)] as Uint8Array[];
          const got = await rootFromInclusionPath(leaf, i, size, swapped);
          expect(got === null ? null : hex(got)).not.toBe(root);
        }
      }
      expect(await rootFromInclusionPath(all[0] as Uint8Array, size, size, [])).toBeNull();
      expect(await rootFromInclusionPath(all[0] as Uint8Array, -1, size, [])).toBeNull();
    }
  }, 60_000);

  it("keeps a leaf from being read as an inner node (the 0x00 and 0x01 prefixes)", async () => {
    const [a, b] = [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)];
    const joined = new Uint8Array([...a, ...b]);
    expect(hex(await leafHash(joined))).not.toBe(hex(await nodeHash(a, b)));
  });

  it("refuses sizes and indexes that are not a tree's", () => {
    for (const [i, n] of [
      [0, 0],
      [1, 1],
      [-1, 4],
      [0.5, 4],
      [0, 2.5],
      [0, Number.NaN],
    ] as const)
      expect(inclusionPathLength(i, n), `${i} ${n}`).toBeNull();
    expect(inclusionPathLength(0, 1)).toBe(0);
    expect(inclusionPathLength(5, 2 ** 20)).toBe(20);
  });
});

interface Case {
  readonly name: string;
  readonly jws: unknown;
  readonly anchor: unknown;
  readonly expected: Record<string, unknown>;
}
const { cases } = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/receipt-anchors/anchors.json", import.meta.url),
    "utf8",
  ),
) as { cases: Case[] };

describe("verifyAnchorProof (ADR-023 §4.2)", () => {
  it.each(cases)("$name → $expected.result", async (c) => {
    expect(await verifyAnchorProof(c.jws, c.anchor)).toEqual(c.expected);
  });

  it("covers every result", () => {
    const seen = new Set(cases.map((c) => c.expected["result"]));
    for (const r of ["included", "not_included", "label_mismatch", "malformed"])
      expect(seen.has(r), r).toBe(true);
  });

  it("never throws on input out of form", async () => {
    const good = cases[0] as Case;
    for (const [jws, anchor] of [
      [good.jws, null],
      [good.jws, "x"],
      [good.jws, { ...(good.anchor as object), path: "x" }],
      [good.jws, { ...(good.anchor as object), chains: [null] }],
      [`${"A".repeat(30000)}.a.a`, good.anchor],
      [7, good.anchor],
    ] as const)
      expect((await verifyAnchorProof(jws, anchor)).result).toBe("malformed");
  });
});

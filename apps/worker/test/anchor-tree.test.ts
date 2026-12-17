// ADR-023 §2.2: the worker's tree, checked against RFC 9162 §2.1 written the RFC's way (recursive,
// split at the largest power of two below n), not the level-by-level way the worker builds it.
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { anchorTreeSize, buildAnchorTree } from "../src/anchor-tree.js";

const sha = (...p: Uint8Array[]) => {
  const h = createHash("sha256");
  for (const x of p) h.update(x);
  return h.digest();
};
const leafHash = (d: Uint8Array) => sha(Uint8Array.of(0), d);
const split = (n: number) => {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
};
/** RFC 9162 §2.1.1, MTH over leaf hashes. */
const mth = (h: Buffer[]): Buffer =>
  h.length === 1
    ? (h[0] as Buffer)
    : sha(Uint8Array.of(1), mth(h.slice(0, split(h.length))), mth(h.slice(split(h.length))));
/** RFC 9162 §2.1.3.2: the root from an inclusion path. */
const rootFromPath = (leaf: Buffer, index: number, size: number, path: readonly Uint8Array[]) => {
  let [fn, sn, r] = [index, size - 1, leaf];
  for (const p of path) {
    if (fn % 2 === 1 || fn === sn) {
      r = sha(Uint8Array.of(1), p, r);
      while (fn % 2 === 0 && fn !== 0) [fn, sn] = [fn >> 1, sn >> 1];
    } else r = sha(Uint8Array.of(1), r, p);
    [fn, sn] = [fn >> 1, sn >> 1];
  }
  return sn === 0 ? r : null;
};

/** A repeatable byte source (tests only), and the bytes it gave, in order. */
const counter = () => {
  let n = 0;
  const given: Buffer[] = [];
  return {
    given,
    random: (len: number) => {
      const b = sha(Buffer.from(`seed-${String(n++)}`)).subarray(0, len);
      given.push(Buffer.from(b));
      return new Uint8Array(b);
    },
  };
};
const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    signatureId: randomUUID(),
    jws: `eyJhbGciOiJFZERTQSJ9.eyJuIjo${String(i)}fQ.c2ln${String(i)}`,
  }));

describe("anchor tree (ADR-023 §2.2)", () => {
  it("the size is the smallest power of two of at least 16 and the leaf count", () => {
    expect([1, 16, 17, 32, 33, 1000].map(anchorTreeSize)).toEqual([16, 16, 32, 32, 64, 1024]);
  });

  it.each([1, 2, 15, 16, 17, 40])(
    "%i real leaves: every path gives the RFC root, leaves sorted by hash",
    (n) => {
      const c = counter();
      const input = rows(n);
      const t = buildAnchorTree(input, c.random);
      expect(t.treeSize).toBe(anchorTreeSize(n));
      expect(t.leaves).toHaveLength(n);
      // Every leaf hash of the tree: the real ones from salt ‖ JWS, the dummies from their bytes.
      const real = t.leaves.map((l) => {
        const jws = input.find((r) => r.signatureId === l.signatureId)?.jws ?? "";
        return { index: l.leafIndex, hash: leafHash(Buffer.concat([l.salt, Buffer.from(jws)])) };
      });
      const dummies = c.given.slice(n).map((d) => leafHash(d));
      const all = [...real.map((r) => r.hash), ...dummies].sort((a, b) => Buffer.compare(a, b));
      expect(all).toHaveLength(t.treeSize);
      expect(Buffer.from(t.root).equals(mth(all))).toBe(true);
      for (const r of real) {
        expect(all[r.index]?.equals(r.hash)).toBe(true);
        const l = t.leaves.find((x) => x.leafIndex === r.index);
        expect(l?.path).toHaveLength(Math.log2(t.treeSize));
        expect(rootFromPath(r.hash, r.index, t.treeSize, l?.path ?? [])?.equals(t.root)).toBe(true);
      }
      // A salt is fresh per leaf.
      expect(new Set(t.leaves.map((l) => Buffer.from(l.salt).toString("hex"))).size).toBe(n);
    },
  );

  it("refuses an empty input and a short random source", () => {
    expect(() => buildAnchorTree([])).toThrow(RangeError);
    expect(() => buildAnchorTree(rows(1), () => new Uint8Array(31))).toThrow(RangeError);
  });

  it("by default the salts and dummies are random: two builds differ", () => {
    const input = rows(3);
    expect(Buffer.from(buildAnchorTree(input).root)).not.toEqual(
      Buffer.from(buildAnchorTree(input).root),
    );
  });
});

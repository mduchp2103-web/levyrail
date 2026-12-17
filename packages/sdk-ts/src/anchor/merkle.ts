// The Merkle tree of RFC 9162 §2.1 (Certificate Transparency 2.0) with SHA-256, as ADR-023 §2.2
// uses it unchanged: leaf hash SHA-256(0x00 ‖ data), inner node SHA-256(0x01 ‖ left ‖ right), and a
// tree of n leaves split at the largest power of two below n. Web Crypto only, no dependency.

/** Bytes on a plain ArrayBuffer, as Web Crypto takes them. */
type Bytes = Uint8Array<ArrayBuffer>;

const sha256 = async (parts: readonly Uint8Array[]): Promise<Bytes> => {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", all));
};

const LEAF = Uint8Array.of(0x00);
const NODE = Uint8Array.of(0x01);

/** RFC 9162 §2.1.1: the hash of one leaf's data. */
export const leafHash = (data: Uint8Array): Promise<Bytes> => sha256([LEAF, data]);

/** RFC 9162 §2.1.1: the hash of an inner node. */
export const nodeHash = (left: Uint8Array, right: Uint8Array): Promise<Bytes> =>
  sha256([NODE, left, right]);

/** The largest power of two strictly below `n` (n ≥ 2). */
const split = (n: number): number => {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
};

const isSize = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 1;

/**
 * The number of hashes in the inclusion path of leaf `index` in a tree of `size` leaves
 * (RFC 9162 §2.1.3.1), or `null` when `index` is not a leaf of that tree.
 */
export const inclusionPathLength = (index: number, size: number): number | null => {
  if (!isSize(size) || !Number.isSafeInteger(index) || index < 0 || index >= size) return null;
  let n = 0;
  for (let [m, s] = [index, size]; s > 1; n++) {
    const k = split(s);
    if (m < k) s = k;
    else [m, s] = [m - k, s - k];
  }
  return n;
};

/**
 * RFC 9162 §2.1.3.2: the root that an inclusion path gives for a leaf hash at `index` in a tree
 * of `size` leaves, or `null` when the path cannot be one of that tree (wrong length, index out of
 * range, a hash that is not 32 bytes). The caller compares the result with the expected root.
 */
export const rootFromInclusionPath = async (
  leaf: Uint8Array,
  index: number,
  size: number,
  path: readonly Uint8Array[],
): Promise<Bytes | null> => {
  const want = inclusionPathLength(index, size);
  if (want === null || path.length !== want || leaf.length !== 32) return null;
  if (path.some((p) => p.length !== 32)) return null;
  let [fn, sn] = [index, size - 1];
  let r: Bytes = new Uint8Array(leaf);
  for (const p of path) {
    if (sn === 0) return null;
    if (fn % 2 === 1 || fn === sn) {
      r = await nodeHash(p, r);
      // skip the levels where this node is the last one and has no right sibling
      while (fn % 2 === 0 && fn !== 0) {
        fn = Math.floor(fn / 2);
        sn = Math.floor(sn / 2);
      }
    } else {
      r = await nodeHash(r, p);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 ? r : null;
};

/** RFC 9162 §2.1.1: the Merkle Tree Hash of a list of leaf hashes (at least one). */
export const treeHash = async (leaves: readonly Uint8Array[]): Promise<Bytes> => {
  if (leaves.length === 0) throw new RangeError("a tree has at least one leaf");
  if (leaves.length === 1) return new Uint8Array(leaves[0] as Uint8Array);
  const k = split(leaves.length);
  return nodeHash(await treeHash(leaves.slice(0, k)), await treeHash(leaves.slice(k)));
};

/** RFC 9162 §2.1.3.1: the inclusion path of leaf `index` among `leaves` (leaf hashes). */
export const inclusionPath = async (
  index: number,
  leaves: readonly Uint8Array[],
): Promise<Bytes[]> => {
  if (inclusionPathLength(index, leaves.length) === null)
    throw new RangeError("index is not a leaf of this tree");
  if (leaves.length === 1) return [];
  const k = split(leaves.length);
  return index < k
    ? [...(await inclusionPath(index, leaves.slice(0, k))), await treeHash(leaves.slice(k))]
    : [...(await inclusionPath(index - k, leaves.slice(k))), await treeHash(leaves.slice(0, k))];
};

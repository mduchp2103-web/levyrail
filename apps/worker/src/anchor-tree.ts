import { createHash, randomBytes } from "node:crypto";
import type { AnchorInputRow, AnchorLeafInput, AnchorLeafKind } from "@levyrail/db";

/**
 * The daily tree of ADR-023 §2.2: RFC 9162 §2.1 with SHA-256, unchanged. Each real leaf's data is
 * a fresh 32-byte salt followed by the JWS's ASCII bytes; dummy leaves are 32 random bytes; the
 * tree is padded to `tree_size`, the smallest power of two that is at least 16 and at least the
 * number of real leaves; every leaf is sorted by its hash, byte by byte. For a power-of-two size,
 * RFC 9162's split is the halfway point, so the tree is a full binary tree and a leaf's side at
 * each level is the low bit of its index there (the database's `anchor_path_root` reads it so).
 * The database rebuilds every real leaf and path before storing (§3), so this code is checked by
 * an independent implementation on each build.
 *
 * Leaves of every kind (0180: receipt and verification signatures) share one tree: a leaf is the
 * same SHA-256(0x00 ‖ salt ‖ jws_ascii) whatever its kind, over the JWS the database gave for that
 * kind (its header names the kind), and the tree's order is the hash order over all of them, which
 * is the order `record_anchor_batch` checks. Each real leaf keeps its row's kind, and the database
 * rebuilds it with that kind's header only.
 */
export type AnchorTreeLeaf = AnchorLeafInput & { readonly kind: AnchorLeafKind };

export interface AnchorTree {
  readonly treeSize: number;
  readonly root: Uint8Array;
  readonly leaves: readonly AnchorTreeLeaf[];
}

const sha256 = (...parts: Uint8Array[]): Buffer => {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
};
const LEAF = Uint8Array.of(0x00);
const NODE = Uint8Array.of(0x01);

/** The smallest power of two that is at least 16 and at least `n`. */
export function anchorTreeSize(n: number): number {
  let size = 16;
  while (size < n) size *= 2;
  return size;
}

/**
 * Builds the tree for `rows` (at least one). `random` gives fresh CSPRNG bytes; tests replace it
 * only to make a tree repeatable, never in production. A row with no kind is a receipt.
 */
export function buildAnchorTree(
  rows: readonly AnchorInputRow[],
  random: (n: number) => Uint8Array = (n) => randomBytes(n),
): AnchorTree {
  if (rows.length === 0) throw new RangeError("an anchor tree has at least one real leaf");
  const size = anchorTreeSize(rows.length);
  type Item = {
    id: string | null;
    kind: AnchorLeafKind | null;
    salt: Uint8Array | null;
    hash: Buffer;
  };
  const items: Item[] = rows.map((r) => {
    const salt = random(32);
    if (salt.length !== 32) throw new RangeError("a salt is 32 bytes");
    return {
      id: r.signatureId,
      kind: r.kind ?? "receipt",
      salt,
      hash: sha256(LEAF, salt, Buffer.from(r.jws, "ascii")),
    };
  });
  while (items.length < size) {
    const data = random(32);
    if (data.length !== 32) throw new RangeError("a dummy leaf is 32 bytes");
    items.push({ id: null, kind: null, salt: null, hash: sha256(LEAF, data) });
  }
  items.sort((a, b) => Buffer.compare(a.hash, b.hash));
  const levels: Buffer[][] = [items.map((x) => x.hash)];
  for (let level = levels[0] as Buffer[]; level.length > 1;) {
    const up: Buffer[] = [];
    for (let i = 0; i < level.length; i += 2) {
      up.push(sha256(NODE, level[i] as Buffer, level[i + 1] as Buffer));
    }
    levels.push(up);
    level = up;
  }
  const leaves: AnchorTreeLeaf[] = [];
  items.forEach((x, index) => {
    if (x.id === null || x.kind === null || x.salt === null) return;
    const path: Buffer[] = [];
    for (let l = 0, i = index; l < levels.length - 1; l++, i >>= 1) {
      path.push((levels[l] as Buffer[])[i ^ 1] as Buffer);
    }
    leaves.push({ kind: x.kind, signatureId: x.id, leafIndex: index, salt: x.salt, path });
  });
  return { treeSize: size, root: (levels.at(-1) as Buffer[])[0] as Buffer, leaves };
}

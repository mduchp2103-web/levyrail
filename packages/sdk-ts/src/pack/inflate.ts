// A small, strict inflater (RFC 1951) for the entries of an evidence pack (ADR-034 §4.2). The
// platform's `DecompressionStream` cannot serve: it does not say where the stream ended, engines
// differ on bytes after it, and "deflate-raw" is missing from older Node 20 releases. This one works
// on a whole input, never writes more than the caller's limit plus one byte, and accepts what zlib
// accepts.

/** The inflated bytes and how many input bytes the stream took; `"long"` when it holds more than
 * the limit; `null` when it is not a whole, well-formed stream. */
export type Inflated = { readonly bytes: Uint8Array; readonly consumed: number } | "long" | null;

class Broken extends Error {}
class Long extends Error {}

/** A canonical Huffman code: how many codes have each length, and the symbols in code order. The
 * arrays are used again for each block: a small stream can have millions of blocks. */
interface Code {
  readonly count: Uint16Array;
  readonly next: Uint16Array;
  readonly symbol: Uint16Array;
}
const emptyCode = (): Code => ({
  count: new Uint16Array(MAX_BITS + 1),
  next: new Uint16Array(MAX_BITS + 2),
  symbol: new Uint16Array(288),
});

const MAX_BITS = 15;
const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
/** The order in which a dynamic block gives the lengths of its code-length code (§3.2.7). */
const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Makes `code` the code of these lengths. One with too many codes is refused, and so is one with too few,
 * except, as in zlib, a literal or distance code of a single one-bit code (`lone`). */
const codeOf = (lengths: Uint8Array, lone: boolean, code: Code): Code => {
  const { count, next, symbol } = code;
  count.fill(0);
  for (const n of lengths) count[n] = (count[n] as number) + 1;
  const used = lengths.length - (count[0] as number);
  let left = 1;
  for (let n = 1; n <= MAX_BITS; n++) {
    left = left * 2 - (count[n] as number);
    if (left < 0) throw new Broken();
  }
  if (left > 0 && used > 0 && !(lone && used === count[1])) throw new Broken();
  next[1] = 0;
  for (let n = 1; n <= MAX_BITS; n++) next[n + 1] = (next[n] as number) + (count[n] as number);
  for (let s = 0; s < lengths.length; s++) {
    const n = lengths[s] as number;
    if (n === 0) continue;
    symbol[next[n] as number] = s;
    next[n] = (next[n] as number) + 1;
  }
  return code;
};

/** The fixed codes (§3.2.6). */
const FIXED_LITERAL = codeOf(
  Uint8Array.from({ length: 288 }, (_, s) => (s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8)),
  false,
  emptyCode(),
);
const FIXED_DIST = codeOf(new Uint8Array(32).fill(5), false, emptyCode());

/** Inflates the raw deflate stream at the start of `src`, to at most `limit` bytes. */
export const inflate = (src: Uint8Array, limit: number): Inflated => {
  let at = 0; // the next input byte
  let hold = 0; // bits taken from the input and not used yet, the lowest first
  let held = 0;
  let out = new Uint8Array(Math.min(limit + 1, Math.max(1024, src.length * 4)));
  let size = 0;
  const own = new Uint8Array(19); // a dynamic block's code lengths, first its own code's
  const all = new Uint8Array(286 + 30);
  const [ownCode, literalCode, distCode] = [emptyCode(), emptyCode(), emptyCode()];

  const bits = (n: number): number => {
    while (held < n) {
      if (at >= src.length) throw new Broken();
      hold |= (src[at++] as number) << held;
      held += 8;
    }
    const v = hold & ((1 << n) - 1);
    hold >>>= n;
    held -= n;
    return v;
  };
  const symbolOf = (code: Code): number => {
    let [v, first, index] = [0, 0, 0];
    for (let n = 1; n <= MAX_BITS; n++) {
      v |= bits(1);
      const count = code.count[n] as number;
      if (v - first < count) return code.symbol[index + v - first] as number;
      index += count;
      first = (first + count) << 1;
      v <<= 1;
    }
    throw new Broken();
  };
  /** Room for `n` more bytes; past the limit, the stream is `"long"`. */
  const room = (n: number): void => {
    if (size + n > limit) throw new Long();
    if (size + n <= out.length) return;
    const more = new Uint8Array(Math.min(limit + 1, Math.max(size + n, out.length * 2)));
    more.set(out);
    out = more;
  };

  const stored = (): void => {
    hold = 0; // the rest of the byte is skipped; `bits` never holds a whole unused byte
    held = 0;
    const n = bits(16);
    if ((bits(16) ^ 0xffff) !== n || at + n > src.length) throw new Broken();
    room(n);
    out.set(src.subarray(at, at + n), size);
    at += n;
    size += n;
  };
  const coded = (literal: Code, dist: Code): void => {
    for (;;) {
      const s = symbolOf(literal);
      if (s === 256) return;
      if (s < 256) {
        room(1);
        out[size++] = s;
        continue;
      }
      const base = LENGTH_BASE[s - 257];
      if (base === undefined) throw new Broken();
      const length = base + bits(LENGTH_EXTRA[s - 257] as number);
      const d = symbolOf(dist);
      const far = DIST_BASE[d];
      if (far === undefined) throw new Broken();
      const back = far + bits(DIST_EXTRA[d] as number);
      if (back > size) throw new Broken();
      room(length);
      for (let i = 0; i < length; i++, size++) out[size] = out[size - back] as number;
    }
  };
  const dynamic = (): void => {
    const literals = bits(5) + 257;
    const dists = bits(5) + 1;
    const given = bits(4) + 4;
    if (literals > 286 || dists > 30) throw new Broken();
    own.fill(0);
    for (let i = 0; i < given; i++) own[ORDER[i] as number] = bits(3);
    const code = codeOf(own, false, ownCode);
    const lengths = all.subarray(0, literals + dists);
    for (let i = 0; i < lengths.length;) {
      const s = symbolOf(code);
      if (s < 16) {
        lengths[i++] = s;
        continue;
      }
      if (s === 16 && i === 0) throw new Broken();
      const last = s === 16 ? (lengths[i - 1] as number) : 0;
      const times = s === 16 ? 3 + bits(2) : s === 17 ? 3 + bits(3) : 11 + bits(7);
      if (i + times > lengths.length) throw new Broken();
      lengths.fill(last, i, i + times);
      i += times;
    }
    if (lengths[256] === 0) throw new Broken(); // no end of block
    coded(
      codeOf(lengths.subarray(0, literals), true, literalCode),
      codeOf(lengths.subarray(literals), true, distCode),
    );
  };

  try {
    for (let final = 0; final === 0;) {
      final = bits(1);
      const type = bits(2);
      if (type === 0) stored();
      else if (type === 1) coded(FIXED_LITERAL, FIXED_DIST);
      else if (type === 2) dynamic();
      else throw new Broken();
    }
    return { bytes: out.subarray(0, size), consumed: at };
  } catch (e) {
    if (e instanceof Long) return "long";
    if (e instanceof Broken) return null;
    throw e;
  }
};

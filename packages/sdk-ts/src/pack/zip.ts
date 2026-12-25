// The ZIP of an evidence pack, read as ADR-034 §4.2 allows and no other way: the end record, the
// central directory and the local headers all say the same, and the entries tile the file, so every
// parser reads the same files. The bytes are hostile: nothing here throws, and nothing is inflated
// until asked, nor past the caller's limit plus one byte.
import { inflate } from "./inflate.js";

/** The pack's largest size, and so the largest file in it: 25 MiB (ADR-034 §4.1). */
export const MAX_PACK_BYTES = 25 * 1024 * 1024;
export const MAX_ENTRIES = 10_000;

const END = 22;
const CENTRAL = 46;
const LOCAL = 30;
/** Flag bits 1 and 2 (the deflate level) and 11 (UTF-8 names). Every other one is refused: 0 and 6
 * (encryption), 3 (a data descriptor), 13 (masked headers) and those no pack has a use for. */
const FLAGS = 0x0806;
/** ZIP64, and the Info-ZIP Unicode path and comment, which can give an entry a second name. */
const EXTRAS_REFUSED = [0x0001, 0x7075, 0x6375];
const MAX_EXTRA = 256;
/** What a deflate stream may be over 1.01 times its content: more is padding, work for nothing. */
const MAX_PADDING = 1024;

const PATH = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;
/** The general path rule of `manifest.json`; each meaning then narrows it. */
export const isPackPath = (name: string): boolean =>
  name === "README.txt" || (name.length <= 255 && PATH.test(name));

interface Entry {
  readonly start: number;
  readonly method: number;
  readonly csize: number;
  readonly usize: number;
  readonly crc: number;
}

/** `"long"`: the entry holds more than the limit. `"broken"`: its data is not exactly what its
 * sizes and CRC say. */
export type EntryRead = Uint8Array | "long" | "broken";

export interface PackZip {
  readonly names: readonly string[];
  /** An entry's own size, as its headers say it. */
  readonly size: (name: string) => number | undefined;
  /** The entry's bytes when it holds at most `limit`; `undefined` when there is none. */
  readonly read: (name: string, limit: number) => EntryRead | undefined;
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let i = 0; i < 8; i++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  return c;
});
const crc32 = (b: Uint8Array): number => {
  let c = 0xffffffff;
  for (const x of b) c = (c >>> 8) ^ (CRC[(c ^ x) & 0xff] as number);
  return ~c >>> 0;
};

/** The extra field is short, whole records, and none of them one a pack refuses. */
const extraOk = (view: DataView, at: number, length: number): boolean => {
  if (length > MAX_EXTRA) return false;
  const end = at + length;
  while (at < end) {
    if (at + 4 > end || EXTRAS_REFUSED.includes(view.getUint16(at, true))) return false;
    at += 4 + view.getUint16(at + 2, true);
  }
  return at === end;
};

const readEntry = (data: Uint8Array, e: Entry, limit: number): EntryRead => {
  const raw = data.subarray(e.start, e.start + e.csize);
  if (e.method === 0) {
    if (e.usize > limit) return "long"; // its directory record gives csize = usize
    return crc32(raw) === e.crc ? raw : "broken";
  }
  const got = inflate(raw, Math.min(e.usize, limit));
  // Past its own size, the data contradicts the directory; past the limit alone, it is long.
  if (got === "long") return e.usize > limit ? "long" : "broken";
  if (got === null || got.consumed !== e.csize || got.bytes.length !== e.usize) return "broken";
  return crc32(got.bytes) === e.crc ? got.bytes : "broken";
};

/** Opens the ZIP, or says why it is refused (`malformed`, ADR-034 §4.2). `data` must not change
 * while the result is in use. */
export const openPack = (data: Uint8Array): PackZip | string => {
  if (data.length > MAX_PACK_BYTES) return "the pack is over 25 MiB";
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u16 = (at: number): number => view.getUint16(at, true);
  const u32 = (at: number): number => view.getUint32(at, true);

  const end = data.length - END;
  if (end < 0 || u32(end) !== 0x06054b50) return "the end record is not the last 22 bytes";
  if (end >= 20 && u32(end - 20) === 0x07064b50) return "a ZIP64 record";
  const count = u16(end + 10);
  const directory = u32(end + 16);
  if (u16(end + 4) !== 0 || u16(end + 6) !== 0 || u16(end + 8) !== count || u16(end + 20) !== 0)
    return "the end record names another disk, count or comment";
  if (count > MAX_ENTRIES) return "over 10000 entries";
  if (directory + u32(end + 12) !== end) return "the directory does not end at the end record";

  const entries = new Map<string, Entry>();
  let at = directory;
  let next = 0; // where the next local entry must start
  for (let i = 0; i < count; i++) {
    const refused = `entry ${String(i)} is not one a pack may hold`;
    if (at + CENTRAL > end || u32(at) !== 0x02014b50) return refused;
    const [need, flags, method] = [u16(at + 6), u16(at + 8), u16(at + 10)];
    const [crc, csize, usize] = [u32(at + 16), u32(at + 20), u32(at + 24)];
    const [nameSize, extraSize, commentSize] = [u16(at + 28), u16(at + 30), u16(at + 32)];
    const attributes = u32(at + 38);
    const type = (attributes >>> 16) & 0o170000;
    const nameAt = at + CENTRAL;
    at = nameAt + nameSize + extraSize;
    if (
      at > end ||
      commentSize !== 0 ||
      u16(nameAt - 12) !== 0 || // the disk it starts on
      (need !== 10 && need !== 20) ||
      (flags & ~FLAGS) !== 0 ||
      (method !== 0 && method !== 8) ||
      (method === 0 && csize !== usize) ||
      (method === 8 && csize > usize + Math.floor(usize / 100) + MAX_PADDING) ||
      usize === 0xffffffff ||
      (type !== 0 && type !== 0o100000) || // a link, a directory, a device
      (attributes & 0x10) !== 0 ||
      !extraOk(view, nameAt + nameSize, extraSize)
    )
      return refused;
    // Each byte as one character, never decoded first: a NUL or another encoding fails the grammar.
    const name = String.fromCharCode(...data.subarray(nameAt, nameAt + Math.min(nameSize, 256)));
    if (!isPackPath(name) && name !== "manifest.json" && name !== "manifest.jws") return refused;
    if (entries.has(name)) return "a name twice";

    // The local header: where the entry before it ended, and equal to the directory's record.
    const local = u32(nameAt - 4);
    if (local !== next || local + LOCAL + nameSize > directory || u32(local) !== 0x04034b50)
      return "the entries do not tile the file in the directory's order";
    const localExtra = u16(local + 28);
    const start = local + LOCAL + nameSize + localExtra;
    if (
      u16(local + 4) !== need ||
      u16(local + 6) !== flags ||
      u16(local + 8) !== method ||
      u32(local + 14) !== crc ||
      u32(local + 18) !== csize ||
      u32(local + 22) !== usize ||
      u16(local + 26) !== nameSize ||
      !data
        .subarray(local + LOCAL, local + LOCAL + nameSize)
        .every((b, j) => b === data[nameAt + j]) ||
      start + csize > directory ||
      !extraOk(view, local + LOCAL + nameSize, localExtra)
    )
      return "a local header is not its directory record";
    next = start + csize;
    entries.set(name, { start, method, csize, usize, crc });
  }
  if (at !== end || next !== directory) return "the archive holds more than its entries";
  return {
    names: [...entries.keys()],
    size: (name) => entries.get(name)?.usize,
    read: (name, limit) => {
      const e = entries.get(name);
      return e === undefined ? undefined : readEntry(data, e, limit);
    },
  };
};

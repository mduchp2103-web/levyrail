import { crc32, deflateRawSync } from "node:zlib";
import {
  MAX_PACK_BYTES,
  MAX_PACK_FILES,
  type PackList,
  PackSignatureError,
  PackTooLargeError,
} from "./list.js";

/** 1 January 1980, 00:00: the earliest time a ZIP can hold. The pack's entry times say nothing. */
const DOS_DATE = 0x0021;
const VERSION = 20;
const LOCAL = 30;
const CENTRAL = 46;
const END = 22;

/** The 26 bytes from "version needed" to the extra field's length, the same in both headers. */
const common = (method: number, crc: number, csize: number, usize: number, name: number) => {
  const b = Buffer.alloc(26);
  b.writeUInt16LE(VERSION, 0);
  b.writeUInt16LE(method, 4);
  b.writeUInt16LE(DOS_DATE, 8);
  b.writeUInt32LE(crc, 10);
  b.writeUInt32LE(csize, 14);
  b.writeUInt32LE(usize, 18);
  b.writeUInt16LE(name, 22);
  return b;
};
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

/** The longest JWS a verifier reads. */
const MAX_JWS = 22_025;

/** Whether the payload says it is of this list. The signature itself is the verifier's to check. */
const isOf = (list: PackList, jws: string): boolean => {
  let said: unknown;
  try {
    said = JSON.parse(Buffer.from(jws.split(".")[1] ?? "", "base64url").toString());
  } catch {
    return false;
  }
  if (said === null || typeof said !== "object") return false;
  const p = said as Record<string, unknown>;
  return Object.entries(list.signs).every(([k, v]) => p[k] === v);
};

/**
 * The ZIP of ADR-034 §4.2: `manifest.json`, then `manifest.jws` when the list is signed, then the files
 * in the list's order. No data descriptor, ZIP64, comment or extra field; sizes up front; fixed times.
 * Over 25 MiB, or with the signature of another list, it throws and nothing is built in part.
 */
export const packZip = (list: PackList, jws: string | null): Uint8Array => {
  // Another character would be lost without a word below.
  if (jws !== null && (jws.length > MAX_JWS || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jws)))
    throw new Error("not a compact JWS");
  const entries: { readonly path: string; readonly data: Uint8Array }[] = [
    { path: "manifest.json", data: list.manifest },
    ...(jws === null ? [] : [{ path: "manifest.jws", data: Buffer.from(jws, "ascii") }]),
    ...list.files,
  ];
  if (entries.length > MAX_PACK_FILES) throw new PackTooLargeError("over 10000 entries");
  if (jws !== null && !isOf(list, jws))
    throw new PackSignatureError("the signature of another list");
  const parts: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let at = 0;
  let directorySize = 0;
  for (const { path, data } of entries) {
    const packed = deflateRawSync(data);
    const [method, body] = packed.length < data.length ? [8, packed] : [0, data];
    const name = Buffer.from(path, "ascii");
    const head = common(method, crc32(data), body.length, data.length, name.length);
    parts.push(u32(0x04034b50), head, name, body);
    // After the shared part: comment length, disk, attributes (a regular file), the local header's place.
    directory.push(
      u32(0x02014b50),
      Buffer.from([VERSION, 0]),
      head,
      Buffer.alloc(10),
      u32(at),
      name,
    );
    at += LOCAL + name.length + body.length;
    directorySize += CENTRAL + name.length;
    if (at + directorySize + END > MAX_PACK_BYTES)
      throw new PackTooLargeError("the pack is over 25 MiB");
  }
  const end = Buffer.alloc(END);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(at, 16);
  return new Uint8Array(Buffer.concat([...parts, ...directory, end]));
};

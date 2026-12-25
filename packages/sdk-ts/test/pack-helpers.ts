// A ZIP writer for the evidence pack tests: the shared vectors' own is in Python.
import { crc32, deflateRawSync } from "node:zlib";

/** A plain ZIP, deflated; `raw` gives an entry's stream instead. */
export const zip = (
  files: [string, Uint8Array][],
  raw: Record<string, Uint8Array> = {},
): Uint8Array => {
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let at = 0;
  for (const [name, body] of files) {
    const data = raw[name] ?? deflateRawSync(body);
    const h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0);
    h.writeUInt16LE(8, 4);
    h.writeUInt16LE(33, 8);
    h.writeUInt32LE(crc32(body), 10);
    h.writeUInt32LE(data.length, 14);
    h.writeUInt32LE(body.length, 18);
    h.writeUInt16LE(name.length, 22);
    const c = Buffer.alloc(16);
    c.writeUInt32LE(at, 12);
    local.push(Buffer.from("PK\x03\x04"), h, Buffer.from(name), data);
    central.push(Buffer.from("PK\x01\x02\x14\x00"), h, c.subarray(2), Buffer.from(name));
    at += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...local, directory, end]);
};
export const text = (s: string): Uint8Array => new TextEncoder().encode(s);

// The parts of the evidence pack verifier that the shared vectors do not reach (ADR-034 §4.2): the
// bounds that need a large input, the inflater against zlib, and hostile or changing arguments.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { constants, crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  canonicalBytes,
  checkEvidencePackPayload,
  verifyEvidencePack,
  verifyEvidencePackProofs,
} from "../src/index.js";
import { inflate } from "../src/pack/inflate.js";
import { MAX_PACK_BYTES, openPack } from "../src/pack/zip.js";

const vectors = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/evidence-packs/packs.json", import.meta.url),
    "utf8",
  ),
) as { jwks: Record<string, unknown>; cases: { name: string; pack: string }[] };
const vector = (name: string): Uint8Array => {
  const c = vectors.cases.find((x) => x.name === name);
  if (c === undefined) throw new Error(`no vector ${name}`);
  return new Uint8Array(Buffer.from(c.pack, "base64"));
};
const jwks = vectors.jwks["main"];
const RID = "0b6f3f0e-6a0e-4c3e-9a51-6b1d2f6e1a01";
const options = { expectedKind: "action", expectedReceiptId: RID } as const;
const good = vector("valid: a private pack");

/** A plain ZIP, deflated; `raw` gives an entry's stream instead. */
const zip = (files: [string, Uint8Array][], raw: Record<string, Uint8Array> = {}): Uint8Array => {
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
const text = (s: string): Uint8Array => new TextEncoder().encode(s);
/** An unsigned pack of these files, in the order of their paths. */
const packOf = (files: [string, Uint8Array][], raw?: Record<string, Uint8Array>): Uint8Array => {
  const meaning = (path: string): string =>
    path === "receipt.jws"
      ? "receipt_signature"
      : path.startsWith("confirmations/")
        ? "confirmation"
        : path.endsWith(".root")
          ? "merkle_root"
          : path.startsWith("anchors/")
            ? "merkle_inclusion"
            : "evidence";
  const list = files.map(([path, b]) => ({
    path,
    meaning: meaning(path),
    size: String(b.length),
    sha256: createHash("sha256").update(b).digest("hex"),
  }));
  const manifest = canonicalBytes({
    schema: "levyrail.evidence_pack_manifest.v1",
    receipt_kind: "action",
    receipt_id: RID,
    audience: "private",
    files: list,
  });
  return zip([["manifest.json", manifest], ...files], raw);
};
const resultOf = async (pack: Uint8Array): Promise<string> =>
  (await verifyEvidencePack(pack, jwks, options)).result;

/** Reproducible bytes that do not compress. */
const noise = (n: number, seed = 1): Uint8Array => {
  let x = seed;
  return Uint8Array.from({ length: n }, () => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    return x >>> 16;
  });
};

/** A final dynamic block, as bits: its code-length code gives a length to 16, 18 and 1 only. */
const dynamic = (literals: number, dists: number, rest: string, own = ONE_BIT): string => {
  const five = (n: number): string => [0, 1, 2, 3, 4].map((i) => (n >> i) & 1).join("");
  const three = (n: number | undefined): string => ["000", "100", "010"][n ?? 0] as string;
  const lengths = Array.from({ length: 18 }, (_, i) => three(own[i])).join("");
  return "101" + five(literals) + five(dists) + "0111" + lengths + rest;
};
/** By place in RFC 1951's order: 0 is the symbol 16, 2 is 18 and 17 is 1. */
const ONE_BIT: Record<number, number> = { 2: 1, 17: 1 };
const REPEAT: Record<number, number> = { 0: 2, 2: 2, 17: 1 };
const INCOMPLETE: Record<number, number> = { 2: 1, 17: 2 };
/** 138 and 118 lengths of 0. */
const RUNS = "11111111" + "11101011";

describe("inflate (RFC 1951), as zlib reads it", () => {
  const words = text("the receipt, the list and the files of the pack; ".repeat(900));
  const bodies = [new Uint8Array(), text("a"), new Uint8Array(70_000), noise(70_000), words];
  it("inflates what zlib writes, at every level and strategy, and says where it ends", () => {
    for (const body of bodies)
      for (const level of [0, 1, 6, 9])
        for (const strategy of [
          constants.Z_DEFAULT_STRATEGY,
          constants.Z_HUFFMAN_ONLY,
          constants.Z_RLE,
          constants.Z_FIXED,
        ]) {
          const raw = deflateRawSync(body, { level, strategy });
          const got = inflate(Buffer.concat([raw, text("tail")]), body.length);
          if (got === null || got === "long") throw new Error(String(got));
          expect(got.consumed).toBe(raw.length);
          expect(Buffer.compare(got.bytes, body)).toBe(0);
          if (body.length > 0) expect(inflate(raw, body.length - 1)).toBe("long");
        }
  });

  it("never throws or loops on damaged streams, and refuses every one cut short", () => {
    const raw = deflateRawSync(words);
    for (let n = 0; n < raw.length; n++) expect(inflate(raw.subarray(0, n), 1e6)).toBeNull();
    for (let i = 0; i < raw.length; i++) {
      const bad = Uint8Array.from(raw);
      bad[i] = (bad[i] as number) ^ (1 << (i % 8));
      const got = inflate(bad, words.length);
      if (got !== null && got !== "long")
        expect(got.bytes.length).toBeLessThanOrEqual(words.length);
    }
  });

  it.each([
    // each is a final block, its bits written lowest first
    ["a reserved block type", "111"],
    ["a stored block whose length and its complement differ", "100" + "00000" + "0".repeat(32)],
    ["a distance before the start", "110" + "0000001" + "00000" + "0000000"],
    ["the literal code 286", "110" + "11000110" + "0000000"],
    ["the distance code 30", "110" + "00110000" + "0000001" + "11110" + "0000000"],
    // the next four break one rule each, and would be empty blocks without it: code lengths of 1
    // for the end of the block and for one distance, all others 0
    ["287 literal codes", dynamic(30, 0, RUNS + "0" + "1" + "1100100" + "0" + "0")],
    ["31 distance codes", dynamic(0, 30, RUNS + "0" + "0" + "1" + "1100100" + "0")],
    [
      "a repeat with no length before it",
      dynamic(0, 0, "1000" + "111111111" + "110001011" + "0" + "0" + "0", REPEAT),
    ],
    [
      "an incomplete code-length code",
      dynamic(0, 0, "01111111" + "01101011" + "10" + "10" + "0", INCOMPLETE),
    ],
    ["code lengths of no code", "101" + "00000" + "00000" + "0000" + "0".repeat(80)],
    [
      "too many code lengths of one bit",
      "101" + "00000" + "00000" + "0000" + "100".repeat(4) + "0".repeat(80),
    ],
    [
      "a repeat of no length",
      "101" + "00000" + "00000" + "0000" + "100" + "100" + "000000" + "0".repeat(80),
    ],
    [
      "a run past the last length",
      "101" + "00000" + "00000" + "0000" + "000000" + "100" + "100" + ("1" + "1111111").repeat(3),
    ],
    [
      "no end of block",
      "101" +
        "00000" +
        "00000" +
        "0000" +
        "000" +
        "000" +
        "100" +
        "100" +
        "1" +
        "1111111" +
        "1" +
        "0010111" +
        "1" +
        "1111111" +
        "0".repeat(20),
    ],
  ])("refuses %s", (_, bits) => {
    const all = bits.padEnd(Math.ceil(bits.length / 8) * 8, "0");
    const raw = Uint8Array.from({ length: all.length / 8 }, (_x, i) =>
      parseInt(
        Array.from(all.slice(8 * i, 8 * i + 8))
          .reverse()
          .join(""),
        2,
      ),
    );
    expect(inflate(raw, 1000)).toBeNull();
    expect(() => inflateRawSync(raw)).toThrow();
  });
});

describe("the bounds of a pack (ADR-034 §4.2)", () => {
  it("reads the test's own ZIP, stored nowhere near a bound", async () => {
    expect(await resultOf(packOf([["evidence/a.json", text("{}")]]))).toBe("unsigned");
  });

  it("refuses a ZIP of more than 10 000 entries, and reads one of 10 000", async () => {
    const files = Array.from({ length: 10_000 }, (_, i): [string, Uint8Array] => [
      `evidence/c${String(i).padStart(5, "0")}.json`,
      new Uint8Array(),
    ]);
    expect(await resultOf(packOf(files.slice(1)))).toBe("unsigned");
    expect(await resultOf(packOf(files))).toBe("malformed");
  });

  it("refuses a ZIP over 25 MiB, and a manifest.json or manifest.jws that inflates past it", async () => {
    expect(openPack(new Uint8Array(MAX_PACK_BYTES + 1))).toContain("25 MiB");
    expect(await resultOf(new Uint8Array(MAX_PACK_BYTES + 1))).toBe("malformed");
    const huge = new Uint8Array(MAX_PACK_BYTES + 1).fill(0x20);
    expect(await resultOf(zip([["manifest.json", huge]]))).toBe("malformed");
    const held = openPack(packOf([]));
    if (typeof held === "string") throw new Error(held);
    const list = held.read("manifest.json", MAX_PACK_BYTES) as Uint8Array;
    expect(
      await resultOf(
        zip([
          ["manifest.json", list],
          ["manifest.jws", huge],
        ]),
      ),
    ).toBe("malformed");
  });

  it("reads a listed file of exactly 25 MiB, and stops at a listed size", async () => {
    const zeros = new Uint8Array(MAX_PACK_BYTES);
    expect(await resultOf(packOf([["evidence/a.json", zeros]]))).toBe("unsigned");
    const opened = openPack(packOf([["evidence/a.json", zeros]]));
    if (typeof opened === "string") throw new Error(opened);
    expect(opened.read("evidence/a.json", 10)).toBe("long");
    expect(opened.read("evidence/b.json", 10)).toBeUndefined();
  });

  it("refuses a list of a million objects or arrays before parsing it", async () => {
    for (const x of ["[],", "{},", "0,"]) {
      const raw = text(`{"audience":"private","files":[${x.repeat(1_000_000)}0]}`);
      const started = performance.now();
      expect(await resultOf(zip([["manifest.json", raw]]))).toBe("malformed");
      expect(performance.now() - started).toBeLessThan(5000);
    }
  });

  it("allows padding of empty deflate blocks up to a hundredth and 1024 bytes", async () => {
    const body = new Uint8Array(100_000);
    const own = deflateRawSync(body);
    const room = 100_000 + 1000 + 1024 - own.length;
    const blocks = (n: number): Uint8Array =>
      Buffer.concat([...Array.from({ length: n }, () => Buffer.from("000000ffff", "hex")), own]);
    const path = "evidence/a.json";
    const n = Math.floor(room / 5);
    expect(await resultOf(packOf([[path, body]], { [path]: blocks(n) }))).toBe("unsigned");
    expect(await resultOf(packOf([[path, body]], { [path]: blocks(n + 1) }))).toBe("malformed");
  });
});

describe("the bounds of the proofs in a pack", () => {
  const proofs = (files: [string, Uint8Array][]) =>
    verifyEvidencePackProofs(packOf(files), jwks, options);
  const day = (i: number): string => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);

  it("gives at most 4096 anchor rows, and one more for each file past them", async () => {
    const list = text(JSON.stringify(Array.from({ length: 1000 }, () => 0)));
    const files = Array.from({ length: 6 }, (_, i): [string, Uint8Array] => [
      `anchors/${day(i)}.json`,
      i === 5 ? text(JSON.stringify(Array.from({ length: 95 }, () => 0))) : list,
    ]);
    const { anchors } = await proofs(files);
    expect(anchors).toHaveLength(4096);
    expect(anchors?.filter((a) => a.result === "too_many").map((a) => a.period)).toEqual([day(4)]);
    const more = await proofs([...files, [`anchors/${day(6)}.json`, text("not JSON")]]);
    expect(more.anchors?.at(-1)).toMatchObject({ period: day(6), result: "too_many" });
  });

  it("gives at most 4096 confirmation lines, and one more for each file past them", async () => {
    const cid = (i: number): string =>
      `confirmations/0c3f0a1e-6a0e-4c3e-9a51-${String(i).padStart(12, "0")}.jws`;
    const files = Array.from({ length: 66 }, (_, i): [string, Uint8Array] => [
      cid(i),
      text("\n".repeat(64)),
    ]);
    const { confirmations } = await proofs(files);
    expect(confirmations).toHaveLength(4096 + 2);
    expect(confirmations?.every((c) => c.verdict.result === "malformed")).toBe(true);
  });

  it("tries at most 4096 proofs", async () => {
    const pack = openPack(vector("anchor: included, up to the root file"));
    if (typeof pack === "string") throw new Error(pack);
    const bytes = (name: string) => pack.read(name, MAX_PACK_BYTES) as Uint8Array;
    const [entry] = JSON.parse(new TextDecoder().decode(bytes("anchors/2026-12-16.json"))) as [
      { path: string[] },
    ];
    const jws = new TextDecoder().decode(bytes("receipt.jws")).trim();
    // 64 lines with the entry's labels, no two the same: only the signature differs
    const lines = Array.from({ length: 64 }, (_, i) => jws.slice(0, -4) + `AA${String(i + 10)}`);
    const wrong = { ...entry, path: ["0".repeat(64), ...entry.path.slice(1)] };
    const { anchors } = await proofs([
      ["anchors/2026-12-16.json", text(JSON.stringify(Array.from({ length: 65 }, () => wrong)))],
      ["receipt.jws", text(lines.join("\n"))],
    ]);
    expect(anchors?.slice(0, 64).every((a) => a.result === "not_included")).toBe(true);
    expect(anchors?.[64]?.result).toBe("too_many");
  });

  it("does not build what a small pack inflates to", async () => {
    const files = ["{},", "[],", "["].flatMap((x, i): [string, Uint8Array][] => [
      [`anchors/${day(i)}.json`, text(x.repeat(8_000_000 / x.length))],
    ]);
    files.push(["receipt.jws", new Uint8Array(MAX_PACK_BYTES).fill(10)]);
    const started = performance.now();
    const v = await proofs(files);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(v.anchors?.map((a) => a.result)).toEqual(["too_many", "too_many", "too_many"]);
    expect(v.signatures).toHaveLength(1);
    expect(v.not_checked).toEqual(files.slice(0, 3).map(([name]) => name));
  });

  it("calls a root file checked only when an entry reached it", async () => {
    const root: [string, Uint8Array] = ["anchors/2026-12-16.root", new Uint8Array(32)];
    for (const x of ["[]", "no", "[{}]"]) {
      const v = await proofs([["anchors/2026-12-16.json", text(x)], root]);
      expect(v.not_checked).toEqual(["anchors/2026-12-16.root"]);
    }
    const differs = vector("anchor: a consistent tree whose root is not the root file's");
    const v = await verifyEvidencePackProofs(differs, jwks, options);
    expect(v.not_checked).toEqual(["README.txt", "receipt.json"]);
  });
});

describe("hostile bytes and arguments", () => {
  it("gives a result for a pack cut anywhere", async () => {
    for (let n = 0; n < good.length; n += 13)
      expect(await resultOf(good.subarray(0, n))).toBe("malformed");
  });

  it("is never valid for other files, whichever byte is changed", async () => {
    const files = vector("valid: deflated entries");
    for (const pack of [good, files])
      for (let i = 0; i < pack.length; i += 3) {
        const bad = Uint8Array.from(pack);
        bad[i] = (bad[i] as number) ^ 0x55;
        const v = await verifyEvidencePack(bad, jwks, options);
        // A time field, for one, may change: what is valid still holds exactly the signed files.
        if (v.result === "valid") expect(v.payload?.files_sha256).toHaveLength(64);
        else expect(v.payload).toBeUndefined();
        expect(v.result).not.toBe("unsigned");
      }
  });

  it("reads a private copy: the caller's bytes changing while it awaits change nothing", async () => {
    const bytes = Uint8Array.from(good);
    const pending = verifyEvidencePack(bytes, jwks, options);
    bytes.fill(0);
    expect((await pending).result).toBe("valid");
  });

  it("reads a view into a larger buffer, and refuses what is not bytes", async () => {
    const larger = new Uint8Array(good.length + 20);
    larger.set(good, 7);
    expect(await resultOf(larger.subarray(7, 7 + good.length))).toBe("valid");
    const gone = Uint8Array.from(good);
    structuredClone(gone, { transfer: [gone.buffer] });
    for (const x of [null, undefined, "PK", {}, [1], new ArrayBuffer(8), gone])
      expect(await resultOf(x as Uint8Array)).toBe("malformed");
    for (const keys of [null, undefined, {}, { keys: "x" }])
      expect((await verifyEvidencePack(good, keys, options)).result).toBe("unknown_kid");
  });

  it("throws a TypeError only for the caller's own options", async () => {
    for (const o of [null, {}, { ...options, expectedKind: "recheck" }, { expectedKind: "action" }])
      for (const f of [verifyEvidencePack, verifyEvidencePackProofs])
        await expect(f(good, jwks, o as unknown as typeof options)).rejects.toThrow(TypeError);
  });

  it("names the files whose content it did not check", async () => {
    const v = await verifyEvidencePackProofs(
      vector("anchor: included, up to the root file"),
      jwks,
      options,
    );
    expect(v.pack.files).toHaveLength(5);
    expect(v.not_checked).toEqual(["README.txt", "receipt.json"]);
  });

  it("keeps the payload of a mismatched or untrusted signature out of the pack's own", async () => {
    const v = await verifyEvidencePack(vector("payload: another file_count"), jwks, options);
    expect([v.result, v.signature?.result, v.payload]).toEqual([
      "manifest_mismatch",
      "valid",
      undefined,
    ]);
    const revoked = await verifyEvidencePack(vector("signature: a revoked key"), jwks, options);
    expect(revoked.signature?.untrusted_payload?.receipt_id).toBe(RID);
    expect([revoked.payload, revoked.signature?.payload]).toEqual([undefined, undefined]);
  });

  it("checks a payload's form on its own", async () => {
    const { payload } = await verifyEvidencePack(good, jwks, options);
    expect(checkEvidencePackPayload(payload)).toEqual({ ok: true, payload });
    expect(checkEvidencePackPayload({ ...payload, audience: "all" })).toEqual({
      ok: false,
      path: "$.audience",
    });
    const iss = `https://${"a.".repeat(130)}example`;
    expect(checkEvidencePackPayload({ ...payload, iss })).toEqual({ ok: false, path: "$.iss" });
  });
});

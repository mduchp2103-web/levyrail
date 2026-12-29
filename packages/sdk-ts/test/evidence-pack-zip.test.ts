// The two lowest parts of the evidence pack verifier (ADR-034 §4.2): the inflater against zlib, and
// the ZIP reader against the shared vectors of tests/contract/fixtures/evidence-packs/ and its bounds.
import { readFileSync } from "node:fs";
import { constants, deflateRawSync, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { inflate } from "../src/pack/inflate.js";
import { MAX_ENTRIES, MAX_PACK_BYTES, openPack } from "../src/pack/zip.js";
import { text, zip } from "./pack-helpers.js";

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

const vectors = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/evidence-packs/packs.json", import.meta.url),
    "utf8",
  ),
) as { cases: { name: string; pack: string }[] };
const named = (start: string): [string, Uint8Array][] =>
  vectors.cases
    .filter((c) => c.name.startsWith(start))
    .map((c) => [c.name, new Uint8Array(Buffer.from(c.pack, "base64"))]);
/** What each entry gives, in the ZIP's order. */
const readAll = (pack: Uint8Array): [string, "long" | "broken" | "whole" | undefined][] => {
  const zipped = openPack(pack);
  if (typeof zipped === "string") throw new Error(zipped);
  return zipped.names.map((name) => {
    const body = zipped.read(name, MAX_PACK_BYTES);
    return [name, body instanceof Uint8Array ? "whole" : body];
  });
};

describe("the ZIP of a pack (ADR-034 §4.2, step 1)", () => {
  // an empty archive is a ZIP; it is `malformed` for having no manifest.json, which is not read here
  const refused = named("ZIP: ").filter(([name]) => name !== "ZIP: an empty archive");
  it.each(refused)("refuses %s", (_, pack) => {
    expect(typeof openPack(pack)).toBe("string");
  });

  it.each(named("ZIP data: "))("finds the one damaged entry of %s", (_, pack) => {
    expect(readAll(pack).filter(([, got]) => got !== "whole")).toEqual([
      [expect.any(String), "broken"],
    ]);
  });

  it.each(named("valid: "))("reads every entry of %s", (_, pack) => {
    expect(readAll(pack).every(([, got]) => got === "whole")).toBe(true);
  });

  it("gives the bytes, and nothing for a name that is not there", () => {
    const zipped = openPack(zip([["evidence/a.json", text("{}")]]));
    if (typeof zipped === "string") throw new Error(zipped);
    expect(zipped.read("evidence/a.json", 2)).toEqual(text("{}"));
    expect(zipped.read("evidence/b.json", 2)).toBeUndefined();
    expect([zipped.size("evidence/a.json"), zipped.size("evidence/b.json")]).toEqual([
      2,
      undefined,
    ]);
  });

  it("refuses more than 10 000 entries, and a pack over 25 MiB", () => {
    const files = Array.from({ length: MAX_ENTRIES + 1 }, (_, i): [string, Uint8Array] => [
      `evidence/c${String(i)}.json`,
      new Uint8Array(),
    ]);
    const held = openPack(zip(files.slice(1)));
    expect(typeof held === "string" ? held : held.names.length).toBe(MAX_ENTRIES);
    expect(openPack(zip(files))).toContain("10000 entries");
    expect(openPack(new Uint8Array(MAX_PACK_BYTES + 1))).toContain("25 MiB");
  });

  it("stops at the caller's limit", () => {
    const zeros = new Uint8Array(1_000_000);
    const zipped = openPack(zip([["evidence/a.json", zeros]]));
    if (typeof zipped === "string") throw new Error(zipped);
    expect(zipped.read("evidence/a.json", zeros.length - 1)).toBe("long");
    expect(zipped.read("evidence/a.json", zeros.length)).toHaveLength(zeros.length);
    const stored = openPack(named("valid: a private pack")[0]?.[1] as Uint8Array);
    if (typeof stored === "string") throw new Error(stored);
    expect(stored.read("receipt.json", 9)).toBe("long");
  });

  it("allows padding of empty deflate blocks up to a hundredth and 1024 bytes", () => {
    const body = new Uint8Array(100_000);
    const own = deflateRawSync(body);
    const padded = (n: number): Uint8Array => {
      const blocks = Array.from({ length: n }, () => Buffer.from("000000ffff", "hex"));
      return zip([["evidence/a.json", body]], {
        "evidence/a.json": Buffer.concat([...blocks, own]),
      });
    };
    const n = Math.floor((100_000 + 1000 + 1024 - own.length) / 5);
    expect(readAll(padded(n))).toEqual([["evidence/a.json", "whole"]]);
    expect(typeof openPack(padded(n + 1))).toBe("string");
  });
});

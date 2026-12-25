// The packs both verifiers are tested on (tests/contract/fixtures/evidence-packs): this builder writes the
// same list, byte for byte, for the files of every signed pack whose list is a valid one.
import { readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { expect, it } from "vitest";
import { type ListedFile, type PackMeaning, type PackOf, packList } from "../src/index.js";

interface Case { name: string; pack: string; expected: { result?: string } } // prettier-ignore
const { cases } = JSON.parse(
  readFileSync(
    new URL("../../../tests/contract/fixtures/evidence-packs/packs.json", import.meta.url),
    "utf8",
  ),
) as { cases: Case[] };

/** The entries of a ZIP that a verifier already calls well formed. */
const entries = (zip: Buffer): Map<string, Buffer> => {
  const out = new Map<string, Buffer>();
  let at = zip.readUInt32LE(zip.length - 6);
  while (zip.readUInt32LE(at) === 0x02014b50) {
    const [method, size, name, extra, note, local] = [zip.readUInt16LE(at + 10), zip.readUInt32LE(at + 20), zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt16LE(at + 32), zip.readUInt32LE(at + 42)]; // prettier-ignore
    const from = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(from, from + size);
    out.set(
      zip.toString("utf8", at + 46, at + 46 + name),
      method === 0 ? raw : inflateRawSync(raw),
    );
    at += 46 + name + extra + note;
  }
  return out;
};

const listOf = (c: Case) => {
  const files = entries(Buffer.from(c.pack, "base64"));
  const manifest = String(files.get("manifest.json"));
  const list = JSON.parse(manifest) as { receipt_kind: PackOf["kind"]; receipt_id: string; audience: PackOf["audience"]; files: (Omit<ListedFile, "meaning"> & { meaning: string })[] }; // prettier-ignore
  return { files, manifest, list };
};
const valid = cases.filter((c) => c.expected.result === "valid");
// A re-check's receipt is a code this builder does not write yet (after the debut).
const rechecked = (c: Case) => listOf(c).list.files.some((f) => f.meaning === "recheck_receipt");
const own = valid.filter((c) => !rechecked(c));

it("covers every audience, and leaves out only the packs with a re-check", () => {
  expect(new Set(own.map((c) => listOf(c).list.audience))).toEqual(new Set(["private", "private_withheld", "public"])); // prettier-ignore
  expect(own.length).toBeGreaterThanOrEqual(78);
});

it.each(own)("$name", (c) => {
  const { files, manifest, list } = listOf(c);
  const of = { kind: list.receipt_kind, receiptId: list.receipt_id, audience: list.audience };
  const given = [...list.files].reverse().map((f) => ({ path: f.path, meaning: f.meaning as PackMeaning, data: files.get(f.path) ?? Buffer.alloc(0) })); // prettier-ignore
  expect(Buffer.from(packList(of, given).manifest).toString()).toBe(manifest);
});
